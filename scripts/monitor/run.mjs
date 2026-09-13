#!/usr/bin/env node
// =============================================================================
// CHANGE MONITOR — deterministic fetch → normalize → hash → diff.
//
// Change monitoring, stage 1 (JDC rulings 2026-08-23). No model calls, no
// triage: the monitor only records whether a source's normalized content
// hash moved. Incremental and stalest-first — each run works through the
// fetch_mode="auto" registry rows in last_fetched_at ASC NULLS FIRST order
// until its time budget is spent, then stops cleanly and reports how many
// rows it processed and how many remain. Idempotent: re-running on
// unchanged sources writes the same state again.
//
// Row transitions (diff_status):
//   pending      inserted from the registry, never fetched
//   unchanged    fetched; hash equals the stored hash (or first baseline)
//   changed      fetched; hash differs — previous_hash/changed_at record it.
//                Sticky: later identical fetches leave it 'changed' until a
//                later stage acknowledges the change (nothing in stage 1
//                resets it), so an un-reviewed change is never overwritten
//                by the next night's "no further change".
//   fetch_error  request failed after one retry or returned non-2xx;
//                hashes untouched, consecutive_failures incremented
//   manual       never fetched (Colorado); untouched by the runner
//
// Importable (`runMonitor`) for the Vercel trigger and the tests;
// CLI-runnable for a one-off local pass against MONITOR_DB_URL:
//   MONITOR_DB_URL=postgres://monitor_bot:…  node scripts/monitor/run.mjs [--budget 240]
// =============================================================================

import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { normalizeBody } from "./normalize.mjs";
import { createMemoryStore, createPgStore } from "./store.mjs";

const require = createRequire(import.meta.url);

export function loadRegistry() {
  // Resolved relative to this module so the Vercel bundle (which traces the
  // require) and a local checkout read the same committed file.
  return require("../../registry.json");
}

export function staticRows(registry) {
  return registry.sources.map((s) => ({
    registry_id: s.id,
    ruleset_version: s.ruleset_version,
    diff_status: s.fetch_mode === "manual" ? "manual" : "pending",
  }));
}

// Fetch headers (stage 2.1, JDC 2026-09-13): a mainstream browser
// User-Agent + Accept-Language on ALL fetches. The self-identifying
// "ArkidelChangeMonitor" UA drew bot filtering — malegislature.gov and the
// NY 899-aa(2) source 403'd on all 15 nightly runs to date.
export const FETCH_HEADERS = {
  "user-agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
  accept: "text/html,application/xhtml+xml,application/pdf,*/*;q=0.8",
  "accept-language": "en-US,en;q=0.9",
};

// Per-host overrides (stage 2.1): cga.ct.gov refused the connection on 15
// consecutive runs — give it a longer per-request timeout and one extra
// retry beyond the standard single retry. Everything else keeps the
// defaults.
const HOST_FETCH_OVERRIDES = {
  "cga.ct.gov": { timeoutMs: 40_000, attempts: 3 },
};

/** Resolve the timeout/attempt plan for a URL (default: 2 attempts). */
export function fetchPlanFor(url, defaultTimeoutMs) {
  let host = "";
  try {
    host = new URL(url).hostname;
  } catch {
    /* malformed URL: fall through to the defaults */
  }
  const override = HOST_FETCH_OVERRIDES[host] || {};
  return {
    timeoutMs: override.timeoutMs ?? defaultTimeoutMs,
    attempts: override.attempts ?? 2,
  };
}

async function fetchOnce(fetchImpl, url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      signal: controller.signal,
      redirect: "follow",
      headers: FETCH_HEADERS,
    });
    const body = new Uint8Array(await res.arrayBuffer());
    return { status: res.status, ok: res.ok, contentType: res.headers.get("content-type"), body };
  } finally {
    clearTimeout(timer);
  }
}

/** Fetch with retries on thrown errors or 5xx/429 (default 2 attempts). */
export async function fetchWithRetry(fetchImpl, url, timeoutMs, attempts = 2) {
  let last;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      last = await fetchOnce(fetchImpl, url, timeoutMs);
      if (last.ok || (last.status < 500 && last.status !== 429)) return last;
    } catch (err) {
      last = { status: null, ok: false, error: err?.name === "AbortError" ? "timeout" : String(err?.message || err) };
    }
  }
  return last;
}

/** Pure: derive the next row state from the stored row and a fetch result. */
export function nextRowState(row, result, nowIso) {
  if (!result.ok) {
    return {
      ...row,
      last_fetched_at: nowIso,
      http_status: result.status,
      diff_status: "fetch_error",
      consecutive_failures: (row.consecutive_failures || 0) + 1,
    };
  }
  // nowIso doubles as the fetch date for the normalizer's date-token strip
  // (stage 2.1): a page stamping the current date hashes identically night
  // over night. This changed normalized output for affected sources — a
  // one-time 'changed' wave on the first post-deploy run is expected.
  const { hash, text } = normalizeBody(result.body, result.contentType, nowIso);
  const base = { ...row, last_fetched_at: nowIso, http_status: result.status, consecutive_failures: 0 };
  // Content columns (stage 2, JDC 2026-08-30): current_content holds the
  // normalized text exactly as hashed (null for non-textual bodies, which
  // are hashed as raw bytes); it moves to previous_content only when the
  // hash changes, so a sticky 'changed' row always carries both sides of
  // the diff the review surface renders.
  if (row.content_hash === null || row.content_hash === undefined) {
    return { ...base, content_hash: hash, previous_hash: null, current_content: text, previous_content: null, diff_status: "unchanged" };
  }
  if (hash === row.content_hash) {
    // Same hash means the same normalized text; `?? text` only backfills
    // rows seeded before the content columns existed (stage-1 rows).
    return { ...base, current_content: row.current_content ?? text, diff_status: row.diff_status === "changed" ? "changed" : "unchanged" };
  }
  return {
    ...base,
    previous_hash: row.content_hash,
    content_hash: hash,
    previous_content: row.current_content ?? null,
    current_content: text,
    changed_at: nowIso,
    diff_status: "changed",
  };
}

/**
 * Run one monitor pass.
 * @param {object} opts
 * @param {object} [opts.registry]     parsed registry.json (default: committed file)
 * @param {object} opts.store          a store from store.mjs
 * @param {Function} [opts.fetchImpl]  fetch (default: global fetch)
 * @param {Function} [opts.now]        clock returning ms since epoch
 * @param {number} [opts.budgetSeconds] global time budget (default 240)
 * @param {number} [opts.timeoutMs]    per-request timeout (default 20000)
 */
export async function runMonitor({
  registry = loadRegistry(),
  store,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  budgetSeconds = 240,
  timeoutMs = 20_000,
} = {}) {
  if (!store) throw new Error("runMonitor: a store is required");
  const started = now();
  const deadline = started + budgetSeconds * 1000;

  const inserted = await store.ensureRows(staticRows(registry));
  const byId = new Map(registry.sources.map((s) => [s.id, s]));
  const autoIds = registry.sources.filter((s) => s.fetch_mode === "auto").map((s) => s.id);
  const queue = await store.selectAuto(autoIds);

  const summary = {
    ruleset_version: registry.ruleset_version,
    started_at: new Date(started).toISOString(),
    budget_seconds: budgetSeconds,
    inserted,
    total_auto: queue.length,
    manual: registry.sources.length - autoIds.length,
    processed: 0,
    remaining: queue.length,
    unchanged: 0,
    changed: 0,
    fetch_error: 0,
    stopped_on_budget: false,
    rows: [],
  };

  for (const row of queue) {
    const remainingMs = deadline - now();
    // Leave room for the request itself: stop if less than a quarter of the
    // per-request timeout is left, so a run never overruns its budget.
    if (remainingMs < Math.max(1000, timeoutMs / 4)) {
      summary.stopped_on_budget = true;
      break;
    }
    const source = byId.get(row.registry_id);
    const plan = fetchPlanFor(source.source_url, timeoutMs);
    const result = await fetchWithRetry(
      fetchImpl,
      source.source_url,
      Math.min(plan.timeoutMs, remainingMs),
      plan.attempts,
    );
    const next = nextRowState(row, result, new Date(now()).toISOString());
    await store.writeResult(next);
    summary.processed += 1;
    summary.remaining -= 1;
    summary[next.diff_status] += 1;
    summary.rows.push({ id: row.registry_id, status: next.diff_status, http_status: next.http_status });
  }

  summary.finished_at = new Date(now()).toISOString();
  summary.elapsed_seconds = Math.round((now() - started) / 100) / 10;
  return summary;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const budgetArg = process.argv.indexOf("--budget");
  const budgetSeconds = budgetArg > -1 ? Number(process.argv[budgetArg + 1]) : 240;
  const dry = process.argv.includes("--dry-run");
  const url = process.env.MONITOR_DB_URL;
  if (!url && !dry) {
    console.error("MONITOR_DB_URL is not set (pass --dry-run to use an in-memory store).");
    process.exit(1);
  }
  const store = dry ? createMemoryStore() : await createPgStore(url);
  try {
    const summary = await runMonitor({ store, budgetSeconds });
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    await store.close();
  }
}
