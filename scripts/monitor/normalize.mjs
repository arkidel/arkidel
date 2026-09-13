// =============================================================================
// NORMALIZER — deterministic text extraction + hashing for the change monitor.
//
// No model, no heuristics beyond what is spelled out here. The same bytes
// must always produce the same hash on every host; `normalize.test.js` pins a
// fixture page to its exact normalized text and sha256.
//
// Pipeline for HTML/text responses:
//   1. drop <script>, <style>, <noscript>, <template>, <head>, and comments
//   2. if exactly one trivially identifiable main-content region exists
//      (<main>, <article>, role="main", or id="main-content"/"main"/"content"),
//      keep only that region; otherwise keep the whole document
//   3. strip all remaining tags (block-level tags become newlines)
//   4. decode the common named entities and numeric entities
//   5. collapse all whitespace runs to a single space; trim
// Non-text responses (PDF etc.) are hashed as raw bytes.
// =============================================================================

import { createHash } from "node:crypto";

const DROP_BLOCKS = /<(script|style|noscript|template|head)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
const COMMENTS = /<!--[\s\S]*?-->/g;
const BLOCK_TAGS = /<\/?(p|div|br|li|ul|ol|h[1-6]|tr|td|th|table|section|article|header|footer|nav|main|blockquote|pre|hr|dt|dd|dl|figure|figcaption|address|aside)\b[^>]*>/gi;
const ANY_TAG = /<[^>]+>/g;

const NAMED_ENTITIES = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", sect: "§",
  para: "¶", mdash: "—", ndash: "–", hellip: "…", lsquo: "‘", rsquo: "’",
  ldquo: "“", rdquo: "”", copy: "©", reg: "®", trade: "™", middot: "·",
};

export function decodeEntities(text) {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&([a-z]+);/gi, (m, name) => {
      const v = NAMED_ENTITIES[name.toLowerCase()];
      return v === undefined ? m : v;
    });
}

/**
 * Find a single trivially identifiable main-content region. Returns the
 * region's inner HTML, or null when none (or more than one candidate kind)
 * is present — in which case the caller falls back to the full document.
 */
export function extractMainRegion(html) {
  const candidates = [
    /<main\b[^>]*>([\s\S]*?)<\/main\s*>/i,
    /<article\b[^>]*>([\s\S]*?)<\/article\s*>/i,
    /<([a-z]+)\b[^>]*\brole=["']main["'][^>]*>([\s\S]*?)<\/\1\s*>/i,
    /<([a-z]+)\b[^>]*\bid=["'](?:main-content|main|content)["'][^>]*>([\s\S]*?)<\/\1\s*>/i,
  ];
  for (const re of candidates) {
    const m = html.match(re);
    if (m) return m[m.length - 1];
  }
  return null;
}

export function normalizeHtml(html) {
  let text = String(html).replace(COMMENTS, "").replace(DROP_BLOCKS, "");
  const region = extractMainRegion(text);
  if (region !== null) text = region;
  text = text.replace(BLOCK_TAGS, "\n").replace(ANY_TAG, " ");
  text = decodeEntities(text);
  // Unicode NBSP and other separators fold into plain spaces with \s.
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Strip the FETCH DATE rendered as a date token (stage 2.1, JDC 2026-09-13).
 * law.lis.virginia.gov now embeds a current-date stamp (e.g. "9/13/2026"),
 * which would flip both VA sources' hashes nightly. Deterministic rule: the
 * given fetch date — and only that date — is removed wherever it appears as
 * a numeric M/D/YYYY or MM/DD/YYYY token (UTC date parts; the nightly run at
 * 05:30 UTC and an ET-stamped page agree on the calendar date at that hour).
 * Other dates, including the same date in other renderings, are content and
 * stay. Same bytes + same fetch date always produce the same text and hash.
 */
export function stripFetchDateTokens(text, fetchDate) {
  if (!fetchDate || !text) return text;
  const d = new Date(fetchDate);
  if (isNaN(d.getTime())) return text;
  const m = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  const y = d.getUTCFullYear();
  const re = new RegExp(`(?<![0-9/])0?${m}/0?${day}/${y}(?![0-9/])`, "g");
  return text.replace(re, " ").replace(/\s+/g, " ").trim();
}

export function sha256(input) {
  return createHash("sha256").update(input).digest("hex");
}

export function isTextual(contentType) {
  const ct = String(contentType || "").toLowerCase();
  return ct.includes("html") || ct.includes("xml") || ct.startsWith("text/") || ct.includes("json");
}

/**
 * Normalize a fetched body to { text, hash }. `body` is a Buffer/Uint8Array;
 * textual content types are decoded as UTF-8 and normalized, everything else
 * is hashed as raw bytes (text = null). When `fetchDate` is given, textual
 * output additionally drops that date's numeric tokens
 * (stripFetchDateTokens) BEFORE hashing, so pages stamping the current date
 * hash identically night over night.
 */
export function normalizeBody(body, contentType, fetchDate) {
  if (isTextual(contentType)) {
    const text = stripFetchDateTokens(normalizeHtml(Buffer.from(body).toString("utf8")), fetchDate);
    return { text, hash: sha256(text) };
  }
  return { text: null, hash: sha256(Buffer.from(body)) };
}
