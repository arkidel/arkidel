// =============================================================================
// STORES for monitor_source_state — one Postgres-backed, one in-memory.
//
// The runner talks to a store through three calls:
//   ensureRows(rows)        insert-if-absent the static registry rows
//   selectAuto(ids)         rows for these ids, stalest first
//                           (last_fetched_at ASC NULLS FIRST, then id)
//   writeResult(row)        persist one fetch outcome
// The in-memory store backs the vitest suite so it can run with a stubbed
// clock and fetch; the Postgres store is what production uses, connecting as
// the scoped monitor role via MONITOR_DB_URL (never the service role).
// =============================================================================

import { X509Certificate } from "node:crypto";
import { SUPABASE_CA_PEM, SUPABASE_CA_SHA256 } from "./supabase-ca.mjs";

function compareStalest(a, b) {
  const ta = a.last_fetched_at ? new Date(a.last_fetched_at).getTime() : -Infinity;
  const tb = b.last_fetched_at ? new Date(b.last_fetched_at).getTime() : -Infinity;
  if (ta !== tb) return ta < tb ? -1 : 1;
  return a.registry_id < b.registry_id ? -1 : a.registry_id > b.registry_id ? 1 : 0;
}

export function createMemoryStore(initialRows = []) {
  const rows = new Map(initialRows.map((r) => [r.registry_id, { ...r }]));
  return {
    rows,
    async ensureRows(staticRows) {
      let inserted = 0;
      for (const r of staticRows) {
        if (!rows.has(r.registry_id)) {
          rows.set(r.registry_id, {
            registry_id: r.registry_id,
            ruleset_version: r.ruleset_version,
            last_fetched_at: null,
            http_status: null,
            content_hash: null,
            previous_hash: null,
            changed_at: null,
            diff_status: r.diff_status,
            consecutive_failures: 0,
            current_content: null,
            previous_content: null,
          });
          inserted += 1;
        } else if (rows.get(r.registry_id).ruleset_version !== r.ruleset_version) {
          rows.get(r.registry_id).ruleset_version = r.ruleset_version;
        }
      }
      return inserted;
    },
    async selectAuto(ids) {
      const set = new Set(ids);
      return [...rows.values()].filter((r) => set.has(r.registry_id)).map((r) => ({ ...r })).sort(compareStalest);
    },
    async writeResult(row) {
      rows.set(row.registry_id, { ...rows.get(row.registry_id), ...row });
    },
    async close() {},
  };
}

// -----------------------------------------------------------------------------
// DATABASE CONNECTION — verified TLS, always (JDC ruling 2026-12-25).
//
// Every monitor connection goes through createMonitorPool. The server's chain
// and hostname are verified against the committed Supabase CA
// (supabase-ca.mjs); there is no unverified mode and no fallback to one.
//
// SSL params are stripped from MONITOR_DB_URL because pg lets the URL WIN
// over the `ssl` option: `?sslmode=no-verify` silently disables verification,
// and `require` / `verify-full` silently discard the supplied CA. Do not
// remove the stripping as redundant — it is the safety property.
//
// Connection constraint: the direct db.<ref> host is IPv6-only and
// unreachable from Vercel — MONITOR_DB_URL must use the Supavisor pooler host.
// -----------------------------------------------------------------------------

function assertPinnedCa(ca) {
  let fingerprint;
  try {
    fingerprint = new X509Certificate(ca).fingerprint256;
  } catch {
    throw new Error(
      "Monitor DB TLS: the Supabase CA certificate is missing or unreadable (scripts/monitor/supabase-ca.mjs). Refusing to connect.",
    );
  }
  if (fingerprint !== SUPABASE_CA_SHA256) {
    throw new Error(
      "Monitor DB TLS: the CA certificate does not match the pinned Supabase CA fingerprint (scripts/monitor/supabase-ca.mjs). Refusing to connect.",
    );
  }
}

// Pure: connection string in, pg config out. No I/O.
export function buildMonitorDbConfig(connectionString, { ca = SUPABASE_CA_PEM } = {}) {
  assertPinnedCa(ca);
  let url;
  try {
    url = new URL(connectionString);
  } catch {
    // Never rethrow the original: Node attaches the input — the full
    // connection string, password included — to the error object.
    throw new Error("MONITOR_DB_URL is not a valid Postgres URL.");
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new Error("MONITOR_DB_URL is not a valid Postgres URL.");
  }
  for (const key of [...url.searchParams.keys()]) {
    if (/^(ssl|uselibpqcompat$)/i.test(key)) url.searchParams.delete(key);
  }
  return { connectionString: url.toString(), ssl: { ca, rejectUnauthorized: true } };
}

const TLS_ERROR_CODE = /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|^ERR_(TLS|SSL)_/;

// Names a certificate failure as one; every other error passes through.
export function describeDbError(err) {
  const noTls = /server does not support SSL/i.test(err?.message || "");
  if (!noTls && !TLS_ERROR_CODE.test(err?.code || "")) return err;
  return new Error(
    `Monitor DB TLS verification failed (${err.code || "no TLS"}): ${err.message}. ` +
      "The connection was refused; the monitor never falls back to unverified TLS. " +
      "Check that MONITOR_DB_URL uses the Supabase pooler host and that scripts/monitor/supabase-ca.mjs is current.",
    { cause: err },
  );
}

export async function createMonitorPool(connectionString, { max = 2 } = {}) {
  const config = buildMonitorDbConfig(connectionString);
  const { default: pg } = await import("pg");
  const pool = new pg.Pool({ ...config, max });
  return {
    async query(...args) {
      try {
        return await pool.query(...args);
      } catch (err) {
        throw describeDbError(err);
      }
    },
    end: () => pool.end(),
  };
}

export async function createPgStore(connectionString) {
  const pool = await createMonitorPool(connectionString);
  return {
    async ensureRows(staticRows) {
      let inserted = 0;
      for (const r of staticRows) {
        const res = await pool.query(
          `INSERT INTO public.monitor_source_state (registry_id, ruleset_version, diff_status)
           VALUES ($1, $2, $3)
           ON CONFLICT (registry_id) DO UPDATE
             SET ruleset_version = EXCLUDED.ruleset_version
             WHERE monitor_source_state.ruleset_version IS DISTINCT FROM EXCLUDED.ruleset_version
           RETURNING (xmax = 0) AS inserted`,
          [r.registry_id, r.ruleset_version, r.diff_status],
        );
        if (res.rows[0]?.inserted) inserted += 1;
      }
      return inserted;
    },
    async selectAuto(ids) {
      if (ids.length === 0) return [];
      const res = await pool.query(
        `SELECT registry_id, ruleset_version, last_fetched_at, http_status, content_hash,
                previous_hash, changed_at, diff_status, consecutive_failures,
                current_content, previous_content
           FROM public.monitor_source_state
          WHERE registry_id = ANY($1::text[])
          ORDER BY last_fetched_at ASC NULLS FIRST, registry_id ASC`,
        [ids],
      );
      return res.rows;
    },
    async writeResult(row) {
      await pool.query(
        `UPDATE public.monitor_source_state
            SET last_fetched_at = $2, http_status = $3, content_hash = $4, previous_hash = $5,
                changed_at = $6, diff_status = $7, consecutive_failures = $8,
                current_content = $9, previous_content = $10
          WHERE registry_id = $1`,
        [
          row.registry_id, row.last_fetched_at, row.http_status, row.content_hash,
          row.previous_hash, row.changed_at, row.diff_status, row.consecutive_failures,
          row.current_content ?? null, row.previous_content ?? null,
        ],
      );
    },
    async close() {
      await pool.end();
    },
  };
}
