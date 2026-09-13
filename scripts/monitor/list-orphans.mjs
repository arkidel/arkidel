#!/usr/bin/env node
// =============================================================================
// ORPHAN LISTER (stage 2.1, JDC 2026-09-13) — read-only.
//
// Prints monitor_source_state rows whose registry_id no longer appears in
// the committed registry.json. Orphans arise when a source_url amendment
// rotates a URL-hash-suffixed registry id (first case: the VA AG amendment
// of 2026-08-30; the NY DOS amendment of 2026-09-13 adds another) — the
// runner only processes ids in the registry, so the old row sits inert with
// its fetch history.
//
// LISTING ONLY. Deletion of monitor state is a JDC action, taken out of
// band; this script never writes.
//
//   MONITOR_DB_URL=postgres://monitor_bot:…  node scripts/monitor/list-orphans.mjs
//
// Respects MONITOR_DB_CA exactly as store.mjs does (verified TLS when set).
// =============================================================================

import { loadRegistry } from "./run.mjs";

const url = process.env.MONITOR_DB_URL;
if (!url) {
  console.error("MONITOR_DB_URL is not set.");
  process.exit(1);
}

const { default: pg } = await import("pg");
const ca = process.env.MONITOR_DB_CA;
const pool = new pg.Pool({
  connectionString: url,
  max: 1,
  ...(ca ? { ssl: { ca, rejectUnauthorized: true } } : {}),
});

try {
  const registryIds = loadRegistry().sources.map((s) => s.id);
  const res = await pool.query(
    `SELECT registry_id, ruleset_version, diff_status, http_status,
            last_fetched_at, changed_at, consecutive_failures
       FROM public.monitor_source_state
      WHERE registry_id <> ALL($1::text[])
      ORDER BY registry_id`,
    [registryIds],
  );
  if (res.rows.length === 0) {
    console.log("No orphan rows: every monitor_source_state registry_id appears in registry.json.");
  } else {
    console.log(`${res.rows.length} orphan row(s) — in monitor_source_state but absent from registry.json:`);
    for (const r of res.rows) {
      console.log(JSON.stringify(r));
    }
    console.log("Listing only — deletion of monitor state is a JDC action.");
  }
} finally {
  await pool.end();
}
