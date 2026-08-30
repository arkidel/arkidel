// Deterministic diff contracts for the /monitor review surface: sentence
// re-segmentation of the whitespace-collapsed normalized text, LCS diffing,
// and unified-diff context collapsing.

import { describe, expect, it } from "vitest";
import { splitSegments, diffSegments, collapseContext } from "./monitor-diff.js";

describe("splitSegments", () => {
  it("splits on sentence-ish boundaries and keeps the punctuation", () => {
    expect(splitSegments("Notice is required. The clock runs; see § 3(b).")).toEqual([
      "Notice is required.",
      "The clock runs;",
      "see § 3(b).",
    ]);
  });

  it("handles empty and null input", () => {
    expect(splitSegments("")).toEqual([]);
    expect(splitSegments(null)).toEqual([]);
  });
});

describe("diffSegments", () => {
  it("marks identical texts as pure context", () => {
    const ops = diffSegments("A. B. C.", "A. B. C.");
    expect(ops.map((o) => o.type)).toEqual(["context", "context", "context"]);
  });

  it("marks a replaced middle segment as removed + added with surrounding context", () => {
    const ops = diffSegments("A. Old rule text. C.", "A. New rule text. C.");
    expect(ops).toEqual([
      { type: "context", text: "A." },
      { type: "removed", text: "Old rule text." },
      { type: "added", text: "New rule text." },
      { type: "context", text: "C." },
    ]);
  });

  it("marks a pure insertion as added only", () => {
    const ops = diffSegments("A. C.", "A. B. C.");
    expect(ops).toEqual([
      { type: "context", text: "A." },
      { type: "added", text: "B." },
      { type: "context", text: "C." },
    ]);
  });

  it("handles an absent previous side (everything added)", () => {
    const ops = diffSegments("", "A. B.");
    expect(ops.map((o) => o.type)).toEqual(["added", "added"]);
  });
});

describe("collapseContext", () => {
  it("elides context far from changes and keeps the near context", () => {
    const ops = diffSegments("A. B. C. D. E. X. F. G. H. I. J.", "A. B. C. D. E. Y. F. G. H. I. J.");
    const rows = collapseContext(ops, 2);
    expect(rows[0]).toEqual({ type: "ellipsis" });
    expect(rows.map((r) => r.text ?? "…")).toEqual([
      "…",
      "D.",
      "E.",
      "X.",
      "Y.",
      "F.",
      "G.",
      "…",
    ]);
  });

  it("passes short diffs through without ellipsis", () => {
    const ops = diffSegments("A. B.", "A. C.");
    expect(collapseContext(ops, 2)).toEqual(ops);
  });
});
