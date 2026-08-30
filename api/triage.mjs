// Model triage for a monitored-source change (stage 2, JDC rulings
// 2026-08-30). Advisory-only: the output characterizes a diff so counsel can
// prioritize review — it never proposes rule values or citation strings,
// never clears a change, and acknowledgment remains human-only.
//
// POST /api/triage  { registry_id }
// Auth: the caller's Supabase access token (Authorization: Bearer …),
// verified server-side. All reads and the result insert go through a
// caller-scoped Supabase client, so RLS (org membership) governs exactly as
// it does in the app — a non-member sees no row and gets a 404.
// Both content columns are read server-side; the client never supplies the
// text the model sees. Results are cached by diff hash pair
// ("previous:current"): an already-triaged pair returns the stored row with
// no model call.
//
// Env vars (values set by JDC in the Vercel dashboard, never in code):
//   ANTHROPIC_API_KEY               Sensitive; the Anthropic API key
//   VITE_SUPABASE_URL               the project URL (shared with the build)
//   VITE_SUPABASE_PUBLISHABLE_KEY   the publishable key (shared with the build)

import { createClient } from "@supabase/supabase-js";

export const config = { maxDuration: 60 };

const PROMPT_VERSION = "triage-v1";
const MODEL = "claude-sonnet-5";
const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";
// Normalized statute pages run tens of KB; cap each side well above that so
// truncation is a guard, not the norm.
const MAX_SIDE_CHARS = 150_000;

const CLASSIFICATIONS = new Set(["substantive", "cosmetic", "uncertain"]);
const SEVERITIES = new Set(["review_now", "routine_review"]);

const SYSTEM_PROMPT =
  "You are a change-triage assistant for a breach-notification compliance registry. " +
  "You are given the previous and current normalized text of a named statutory or regulatory source page. " +
  "Characterize the change for a privacy attorney's review queue. " +
  "You do not draw legal conclusions, propose rule values, or propose citation strings. " +
  'Respond with ONLY a JSON object, no prose around it, with exactly these keys: ' +
  '"classification" (one of "substantive", "cosmetic", "uncertain"), ' +
  '"affected_provisions" (array of citation strings that appear affected; empty array if none identifiable), ' +
  '"severity_suggestion" (one of "review_now", "routine_review"), ' +
  '"summary" (at most three sentences, in counsel register — e.g. "the source changed", "notice provisions may be affected"). ' +
  "When uncertain, say so: prefer \"uncertain\" and \"review_now\" over guessing.";

function truncate(text) {
  const s = String(text ?? "");
  return s.length > MAX_SIDE_CHARS ? `${s.slice(0, MAX_SIDE_CHARS)} …[truncated]` : s;
}

// Extract the first JSON object from the model's text, tolerating fences.
function parseModelJson(text) {
  const stripped = String(text || "").replace(/^\s*```(?:json)?\s*/i, "").replace(/\s*```\s*$/, "");
  const start = stripped.indexOf("{");
  const end = stripped.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(stripped.slice(start, end + 1));
  } catch {
    return null;
  }
}

// Conservative coercion: an unrecognized classification or severity routes to
// the review-favoring value rather than being trusted.
function normalizeOutput(raw) {
  if (!raw || typeof raw !== "object") return null;
  const classification = CLASSIFICATIONS.has(raw.classification) ? raw.classification : "uncertain";
  const severity = SEVERITIES.has(raw.severity_suggestion) ? raw.severity_suggestion : "review_now";
  const provisions = Array.isArray(raw.affected_provisions)
    ? raw.affected_provisions.filter((p) => typeof p === "string").slice(0, 20)
    : [];
  const summary = typeof raw.summary === "string" ? raw.summary : "";
  if (!summary) return null;
  return {
    classification,
    affected_provisions: provisions,
    severity_suggestion: severity,
    summary,
  };
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.status(405).json({ error: "method not allowed" });
    return;
  }
  const supabaseUrl = process.env.VITE_SUPABASE_URL;
  const supabaseKey = process.env.VITE_SUPABASE_PUBLISHABLE_KEY;
  const anthropicKey = process.env.ANTHROPIC_API_KEY;
  if (!supabaseUrl || !supabaseKey || !anthropicKey) {
    console.error("triage: missing env", {
      VITE_SUPABASE_URL: !supabaseUrl,
      VITE_SUPABASE_PUBLISHABLE_KEY: !supabaseKey,
      ANTHROPIC_API_KEY: !anthropicKey,
    });
    res.status(500).json({ error: "triage endpoint not configured" });
    return;
  }

  const token = (req.headers?.authorization || "").replace(/^Bearer\s+/i, "");
  if (!token) {
    res.status(401).json({ error: "unauthorized" });
    return;
  }
  const supabase = createClient(supabaseUrl, supabaseKey, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: userData, error: userError } = await supabase.auth.getUser(token);
  if (userError || !userData?.user) {
    res.status(401).json({ error: "unauthorized" });
    return;
  }

  const registryId = req.body?.registry_id;
  if (!registryId || typeof registryId !== "string") {
    res.status(400).json({ error: "registry_id is required" });
    return;
  }

  try {
    const { data: row, error: rowError } = await supabase
      .from("monitor_source_state")
      .select("registry_id, content_hash, previous_hash, current_content, previous_content, diff_status")
      .eq("registry_id", registryId)
      .maybeSingle();
    if (rowError) throw rowError;
    // RLS returns no row for a non-member, indistinguishable from a missing
    // id — both are a 404 here.
    if (!row) {
      res.status(404).json({ error: "source not found" });
      return;
    }
    if (row.diff_status !== "changed" || !row.previous_hash) {
      res.status(409).json({ error: "this source has no pending change to triage" });
      return;
    }
    if (row.current_content == null || row.previous_content == null) {
      res.status(409).json({ error: "no stored content for this change (recorded before content capture, or a non-text source)" });
      return;
    }

    const diffHashPair = `${row.previous_hash}:${row.content_hash}`;
    const { data: cachedRows, error: cacheError } = await supabase
      .from("monitor_triage")
      .select("id, registry_id, diff_hash_pair, model, prompt_version, output, created_at")
      .eq("registry_id", registryId)
      .eq("diff_hash_pair", diffHashPair)
      .order("created_at", { ascending: false })
      .limit(1);
    if (cacheError) throw cacheError;
    if (cachedRows?.[0]) {
      res.status(200).json({ ...cachedRows[0], cached: true });
      return;
    }

    // Name the source for the model from the committed registry (static
    // truth), never from client input beyond the id.
    const { createRequire } = await import("node:module");
    const registry = createRequire(import.meta.url)("../registry.json");
    const source = registry.sources.find((s) => s.id === registryId);
    const sourceName = source
      ? `${source.citation} (${source.jurisdiction.toUpperCase()}) — ${source.source_url}`
      : registryId;

    const userPrompt =
      `Source: ${sourceName}\n\n` +
      `PREVIOUS normalized text:\n<<<PREVIOUS\n${truncate(row.previous_content)}\nPREVIOUS>>>\n\n` +
      `CURRENT normalized text:\n<<<CURRENT\n${truncate(row.current_content)}\nCURRENT>>>`;

    const modelRes = await fetch(ANTHROPIC_URL, {
      method: "POST",
      headers: {
        "x-api-key": anthropicKey,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 1024,
        system: SYSTEM_PROMPT,
        messages: [{ role: "user", content: userPrompt }],
      }),
    });
    if (!modelRes.ok) {
      const detail = await modelRes.text().catch(() => "");
      console.error("triage: model call failed", modelRes.status, detail.slice(0, 500));
      res.status(502).json({ error: "triage model call failed" });
      return;
    }
    const modelBody = await modelRes.json();
    const text = (modelBody?.content || [])
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("\n");
    const output = normalizeOutput(parseModelJson(text));
    if (!output) {
      console.error("triage: unparseable model output", text.slice(0, 500));
      res.status(502).json({ error: "triage output could not be parsed" });
      return;
    }

    // Insert through the caller-scoped client: the authenticated role's
    // append-only insert policy governs; nothing here can update or delete.
    const { data: stored, error: insertError } = await supabase
      .from("monitor_triage")
      .insert({
        registry_id: registryId,
        diff_hash_pair: diffHashPair,
        model: MODEL,
        prompt_version: PROMPT_VERSION,
        output,
      })
      .select("id, registry_id, diff_hash_pair, model, prompt_version, output, created_at")
      .single();
    if (insertError) throw insertError;

    res.status(200).json({ ...stored, cached: false });
  } catch (err) {
    console.error("triage failed:", err);
    res.status(500).json({ error: String(err?.message || err) });
  }
}
