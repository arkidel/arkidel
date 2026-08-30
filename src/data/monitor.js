// Change-monitor data-access module (stage 2, JDC rulings 2026-08-30).
//
// Part of the data-access boundary: components reach the monitor tables only
// through these named functions. Access is RLS-scoped server-side (stage-2
// migration): org members read monitor_source_state / monitor_acknowledgments
// / monitor_triage; the only write paths the app holds are the append-only
// acknowledgment insert and the single-purpose diff_status reset below
// (column-level grant — the app cannot touch hashes, content, or fetch
// state, which remain the monitor role's alone).

import { supabase } from "../lib/supabase.js";
import { getSession } from "../auth/session.js";

const STATE_COLUMNS =
  "registry_id, ruleset_version, last_fetched_at, http_status, content_hash, previous_hash, changed_at, diff_status, consecutive_failures, current_content, previous_content";

// All fetch-state rows, keyed by registry id in the caller. The /monitor
// review surface joins these to registry.json (static truth) client-side.
export async function listMonitorSourceState() {
  const { data, error } = await supabase
    .from("monitor_source_state")
    .select(STATE_COLUMNS)
    .order("registry_id");
  if (error) throw error;
  return data;
}

// Acknowledge a source change — the ONLY path that clears a sticky 'changed'
// (JDC ruling 2026-08-30; triage never writes here). Human-only, two steps:
//   1. append the monitor_acknowledgments audit row (never updated/deleted);
//   2. promote the acknowledged hash to baseline by resetting diff_status to
//      'unchanged' — guarded on content_hash, so if a NEWER change landed
//      between review and confirm, the newer change stays 'changed' (the ack
//      row still records what was reviewed; promoted comes back false).
// 'reverified' does NOT touch data.js — verified-date changes remain
// JDC-signed amendments through the normal channel; the note records where
// the amendment landed when applicable.
export async function acknowledge({ registryId, acknowledgedHash, disposition, note, userId }) {
  const { error: ackError } = await supabase.from("monitor_acknowledgments").insert({
    registry_id: registryId,
    acknowledged_hash: acknowledgedHash,
    disposition,
    note: note || null,
    acknowledged_by: userId,
  });
  if (ackError) throw ackError;

  const { data, error } = await supabase
    .from("monitor_source_state")
    .update({ diff_status: "unchanged" })
    .eq("registry_id", registryId)
    .eq("content_hash", acknowledgedHash)
    .select("registry_id, diff_status");
  if (error) throw error;
  return { promoted: (data || []).length > 0 };
}

// Cached triage output for one diff (registry id + "previous:current" hash
// pair), newest first. Returns null when the pair has never been triaged.
export async function getTriageForPair(registryId, diffHashPair) {
  const { data, error } = await supabase
    .from("monitor_triage")
    .select("id, registry_id, diff_hash_pair, model, prompt_version, output, created_at")
    .eq("registry_id", registryId)
    .eq("diff_hash_pair", diffHashPair)
    .order("created_at", { ascending: false })
    .limit(1);
  if (error) throw error;
  return data?.[0] ?? null;
}

// Run model triage for one changed source — on demand only, never
// automatically. The serverless endpoint verifies the caller's Supabase
// access token, reads both content columns server-side (the client never
// supplies the text the model sees), caches by diff hash pair, and stores
// the advisory output in monitor_triage.
export async function requestTriage(registryId) {
  const { data } = await getSession();
  const token = data?.session?.access_token;
  if (!token) throw new Error("Not signed in.");
  const res = await fetch("/api/triage", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ registry_id: registryId }),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(body?.error || `Triage request failed (${res.status}).`);
  }
  return body;
}
