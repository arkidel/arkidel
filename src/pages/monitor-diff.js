// Deterministic client-side diff for the /monitor review surface (stage 2,
// JDC rulings 2026-08-30). Pure functions, no React.
//
// The monitor stores normalized text with all whitespace collapsed to single
// spaces (scripts/monitor/normalize.mjs), so a stored page is one long line.
// To render a readable unified diff the text is re-segmented on sentence-ish
// boundaries (. ; :) and diffed segment-wise with a longest-common-subsequence
// pass. No model involvement anywhere in this file — the diff the reviewer
// sees is exactly the stored text, re-lined.

export function splitSegments(text) {
  if (!text) return [];
  return String(text)
    .split(/(?<=[.;:]) +/)
    .map((s) => s.trim())
    .filter(Boolean);
}

// Above this many DP cells the quadratic LCS is not worth it; fall back to
// "everything removed, everything added" for the untrimmed middle.
const MAX_LCS_CELLS = 1_000_000;

function lcsOps(a, b) {
  if (a.length * b.length > MAX_LCS_CELLS) {
    return [
      ...a.map((text) => ({ type: "removed", text })),
      ...b.map((text) => ({ type: "added", text })),
    ];
  }
  // Standard LCS length table, then a backtrack into ops.
  const rows = a.length + 1;
  const cols = b.length + 1;
  const table = new Uint32Array(rows * cols);
  for (let i = 1; i < rows; i += 1) {
    for (let j = 1; j < cols; j += 1) {
      table[i * cols + j] =
        a[i - 1] === b[j - 1]
          ? table[(i - 1) * cols + (j - 1)] + 1
          : Math.max(table[(i - 1) * cols + j], table[i * cols + (j - 1)]);
    }
  }
  const ops = [];
  let i = a.length;
  let j = b.length;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && a[i - 1] === b[j - 1]) {
      ops.push({ type: "context", text: a[i - 1] });
      i -= 1;
      j -= 1;
    } else if (j > 0 && (i === 0 || table[i * cols + (j - 1)] >= table[(i - 1) * cols + j])) {
      ops.push({ type: "added", text: b[j - 1] });
      j -= 1;
    } else {
      ops.push({ type: "removed", text: a[i - 1] });
      i -= 1;
    }
  }
  return ops.reverse();
}

/**
 * Segment-wise diff of two normalized texts. Returns an ordered list of
 * { type: "context" | "removed" | "added", text } entries covering both
 * inputs in full (context is emitted once).
 */
export function diffSegments(prevText, currText) {
  const a = splitSegments(prevText);
  const b = splitSegments(currText);
  // Trim the common prefix and suffix first — statute pages mostly agree,
  // and this keeps the LCS table small.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  return [
    ...a.slice(0, start).map((text) => ({ type: "context", text })),
    ...lcsOps(a.slice(start, endA), b.slice(start, endB)),
    ...a.slice(endA).map((text) => ({ type: "context", text })),
  ];
}

/**
 * Collapse long context runs to `context` segments on each side of a change,
 * inserting { type: "ellipsis" } markers for elided stretches — the unified-
 * diff presentation. Pure presentation; removed/added entries pass through
 * untouched.
 */
export function collapseContext(ops, context = 2) {
  const keep = new Array(ops.length).fill(false);
  ops.forEach((op, idx) => {
    if (op.type === "context") return;
    for (let k = Math.max(0, idx - context); k <= Math.min(ops.length - 1, idx + context); k += 1) {
      keep[k] = true;
    }
  });
  const out = [];
  let eliding = false;
  ops.forEach((op, idx) => {
    if (op.type !== "context" || keep[idx]) {
      out.push(op);
      eliding = false;
    } else if (!eliding) {
      out.push({ type: "ellipsis" });
      eliding = true;
    }
  });
  return out;
}
