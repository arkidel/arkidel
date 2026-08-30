// Vercel Cron trigger for the change monitor (stage 1, JDC rulings
// 2026-08-23). Plain Vercel serverless function — this is a Vite SPA, no
// framework router. Vercel's cron scheduler calls GET /api/monitor with
// `Authorization: Bearer <CRON_SECRET>` once nightly (vercel.json → crons);
// cron invocations pass Deployment Protection. Anything without that exact
// header is rejected. No model calls, no triage — the run summary is the
// whole response.
//
// Env vars (values set by JDC in the Vercel dashboard, never in code):
//   CRON_SECRET      shared secret Vercel attaches to cron requests
//   MONITOR_DB_URL   Postgres URL for the scoped monitor_bot role (must use
//                    the Supavisor pooler host — the direct db.<ref> host is
//                    IPv6-only and unreachable from Vercel)
//   MONITOR_DB_CA    optional Supabase CA certificate PEM; when set, store.mjs
//                    verifies the TLS chain against it (see store.mjs)

import { timingSafeEqual } from "node:crypto";
import { runMonitor } from "../scripts/monitor/run.mjs";
import { createPgStore } from "../scripts/monitor/store.mjs";

export const config = { maxDuration: 300 };

function authorized(req) {
  const secret = process.env.CRON_SECRET;
  const header = req.headers?.authorization || "";
  if (!secret) return false;
  const expected = Buffer.from(`Bearer ${secret}`);
  const given = Buffer.from(header);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

export default async function handler(req, res) {
  if (!authorized(req)) {
    res.status(401).json({ error: "unauthorized" });
    return;
  }
  if (!process.env.MONITOR_DB_URL) {
    console.error("monitor: MONITOR_DB_URL not configured");
    res.status(500).json({ error: "MONITOR_DB_URL not configured" });
    return;
  }
  // Store creation lives INSIDE the try (JDC 2026-08-30): the 05:30 run that
  // day failed on a bad MONITOR_DB_URL as a silent 500 because createPgStore
  // threw before any catch could log why. Every failure path now
  // console.errors its reason, and the success path console.logs the full
  // summary JSON, so the cron's history reads from the Vercel runtime logs.
  let store = null;
  try {
    store = await createPgStore(process.env.MONITOR_DB_URL);
    const summary = await runMonitor({ store, budgetSeconds: 240 });
    console.log("monitor run summary:", JSON.stringify(summary));
    res.status(200).json(summary);
  } catch (err) {
    console.error("monitor run failed:", err);
    res.status(500).json({ error: String(err?.message || err) });
  } finally {
    if (store) {
      try {
        await store.close();
      } catch (err) {
        console.error("monitor: store close failed:", err);
      }
    }
  }
}
