// @vitest-environment jsdom
//
// /monitor review surface (stage 2, JDC rulings 2026-08-30). Under test:
// the three row states (unchanged, changed-with-diff, failing callout), the
// human acknowledgment flow (audit row + baseline promotion + status reset,
// through the mocked data layer), and the triage panel (advisory label
// always present; cached-by-hash-pair results render without a model call;
// on-demand run goes through requestTriage).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import registry from "../../registry.json";

const { mockData, mockAuth } = vi.hoisted(() => ({
  mockData: {
    listMonitorSourceState: vi.fn(),
    acknowledge: vi.fn(),
    getTriageForPair: vi.fn(),
    requestTriage: vi.fn(),
  },
  mockAuth: { value: { user: { id: "user-1" } } },
}));
vi.mock("../data/monitor.js", () => mockData);
vi.mock("../auth/AuthProvider.jsx", () => ({ useAuth: () => mockAuth.value }));

import Monitor, { TRIAGE_ADVISORY_LABEL, sourceHostPath } from "./Monitor.jsx";

const SOURCE_A = registry.sources[0].id;
const SOURCE_B = registry.sources[1].id;

const changedState = {
  registry_id: SOURCE_A,
  diff_status: "changed",
  last_fetched_at: "2026-08-30T05:30:00Z",
  changed_at: "2026-08-30T05:30:00Z",
  content_hash: "hash-new",
  previous_hash: "hash-old",
  current_content: "Alpha. New rule text. Omega.",
  previous_content: "Alpha. Old rule text. Omega.",
  consecutive_failures: 0,
};

const unchangedState = {
  registry_id: SOURCE_B,
  diff_status: "unchanged",
  last_fetched_at: "2026-08-30T05:30:00Z",
  changed_at: null,
  content_hash: "hash-b",
  previous_hash: null,
  consecutive_failures: 0,
};

const expandChanged = async (user) => {
  await user.click(await screen.findByRole("button", { name: /the source changed — review/i }));
};

beforeEach(() => {
  mockData.listMonitorSourceState.mockResolvedValue([changedState, unchangedState]);
  mockData.getTriageForPair.mockResolvedValue(null);
  mockData.acknowledge.mockResolvedValue({ promoted: true });
  mockData.requestTriage.mockResolvedValue(null);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("Monitor table states", () => {
  it("renders an unchanged row quietly and a changed row with a review control", async () => {
    render(<Monitor />);
    expect(await screen.findByText("No change")).toBeTruthy();
    expect(screen.getByRole("button", { name: /the source changed — review/i })).toBeTruthy();
    // Never-fetched sources render as awaiting their first fetch.
    expect(screen.getAllByText("Awaiting first fetch").length).toBeGreaterThan(0);
  });

  // Stage 2.1 (JDC 2026-09-13): rows sharing a citation were
  // indistinguishable — every row carries its source host + path in small
  // type under the citation.
  it("labels every row with the source host + path under the citation", async () => {
    render(<Monitor />);
    await screen.findByText("No change");

    for (const source of registry.sources) {
      const label = sourceHostPath(source.source_url);
      expect(label).not.toMatch(/^https?:/);
      expect(label).not.toMatch(/^www\./);
      // EU Art. 33/34 share one host+path (they differ by URL fragment), so
      // a label can legitimately appear on more than one row.
      expect(screen.getAllByText(label).length).toBeGreaterThan(0);
    }
    expect(sourceHostPath("https://www.dfs.ny.gov/cybersecurity")).toBe("dfs.ny.gov/cybersecurity");
    expect(sourceHostPath("https://dos.ny.gov/data-security-breach-management")).toBe(
      "dos.ny.gov/data-security-breach-management"
    );
  });

  it("expands a changed row to the unified diff of previous vs current text", async () => {
    const user = userEvent.setup();
    render(<Monitor />);
    await expandChanged(user);

    const diff = await screen.findByTestId("monitor-diff");
    expect(diff.textContent).toContain("Old rule text.");
    expect(diff.textContent).toContain("New rule text.");
    // Unchanged segments render as context, not as change lines.
    expect(diff.textContent).toContain("Alpha.");
  });

  it("renders a flat callout for a repeatedly failing source, with no review control", async () => {
    mockData.listMonitorSourceState.mockResolvedValue([
      { ...unchangedState, diff_status: "fetch_error", consecutive_failures: 3 },
    ]);
    render(<Monitor />);
    const callout = await screen.findByTestId("failing-callout");
    expect(callout.textContent).toMatch(/failed 3 consecutive fetches/i);
    expect(screen.queryByRole("button", { name: /review/i })).toBeNull();
    expect(screen.queryByTestId("monitor-diff")).toBeNull();
  });
});

describe("acknowledgment flow", () => {
  it("records the acknowledgment with the reviewed hash and reloads the table", async () => {
    const user = userEvent.setup();
    render(<Monitor />);
    await expandChanged(user);

    await user.click(
      screen.getByLabelText(/the change is cosmetic; the notice provisions are not affected/i)
    );
    await user.type(screen.getByLabelText(/acknowledgment note/i), "Header rewrap only.");
    await user.click(screen.getByRole("button", { name: /record acknowledgment/i }));

    await waitFor(() => expect(mockData.acknowledge).toHaveBeenCalledTimes(1));
    expect(mockData.acknowledge).toHaveBeenCalledWith({
      registryId: SOURCE_A,
      acknowledgedHash: "hash-new",
      disposition: "dismissed_cosmetic",
      note: "Header rewrap only.",
      userId: "user-1",
    });

    // Promotion succeeded: the change is cleared and the table reloads.
    expect(await screen.findByText(/the acknowledgment was recorded and the change is cleared/i)).toBeTruthy();
    expect(mockData.listMonitorSourceState).toHaveBeenCalledTimes(2);
  });

  it("says the change stays open when a newer change outran the acknowledgment", async () => {
    mockData.acknowledge.mockResolvedValue({ promoted: false });
    const user = userEvent.setup();
    render(<Monitor />);
    await expandChanged(user);

    await user.click(screen.getByLabelText(/re-verified against the modeled provisions/i));
    await user.type(screen.getByLabelText(/acknowledgment note/i), "Re-checked against the intake form.");
    await user.click(screen.getByRole("button", { name: /record acknowledgment/i }));

    expect(await screen.findByText(/a newer change has since been detected/i)).toBeTruthy();
  });

  // Stage-2.1 guardrails (JDC 2026-09-13, after the first live round
  // produced 7 bare 'reverified' entries): nothing pre-selected, and the
  // note is required — the confirm control stays disabled until BOTH an
  // explicit disposition and a non-empty note exist.
  it("pre-selects no disposition and blocks submission until one is chosen AND a note is entered", async () => {
    const user = userEvent.setup();
    render(<Monitor />);
    await expandChanged(user);

    const radios = screen.getAllByRole("radio");
    expect(radios.length).toBe(2);
    for (const radio of radios) expect(radio.checked).toBe(false);

    const confirm = screen.getByRole("button", { name: /record acknowledgment/i });
    expect(confirm.disabled).toBe(true);

    // Disposition alone is not enough.
    await user.click(screen.getByLabelText(/re-verified against the modeled provisions/i));
    expect(confirm.disabled).toBe(true);

    // A whitespace-only note does not count.
    await user.type(screen.getByLabelText(/acknowledgment note/i), "   ");
    expect(confirm.disabled).toBe(true);

    await user.type(screen.getByLabelText(/acknowledgment note/i), "Re-verified; no amendment needed.");
    expect(confirm.disabled).toBe(false);

    // The recorded note is trimmed.
    await user.click(confirm);
    await waitFor(() => expect(mockData.acknowledge).toHaveBeenCalledTimes(1));
    expect(mockData.acknowledge).toHaveBeenCalledWith(
      expect.objectContaining({ note: "Re-verified; no amendment needed." })
    );
  });

  it("blocks submission with a note but no disposition", async () => {
    const user = userEvent.setup();
    render(<Monitor />);
    await expandChanged(user);

    await user.type(screen.getByLabelText(/acknowledgment note/i), "A note without a choice.");
    const confirm = screen.getByRole("button", { name: /record acknowledgment/i });
    expect(confirm.disabled).toBe(true);
    await user.click(confirm);
    expect(mockData.acknowledge).not.toHaveBeenCalled();
  });
});

describe("triage panel", () => {
  it("always renders the advisory-only label on the panel", async () => {
    const user = userEvent.setup();
    render(<Monitor />);
    await expandChanged(user);
    expect(await screen.findByText(TRIAGE_ADVISORY_LABEL)).toBeTruthy();
  });

  it("renders a cached triage for the diff hash pair without offering a re-run", async () => {
    mockData.getTriageForPair.mockResolvedValue({
      id: "t1",
      diff_hash_pair: "hash-old:hash-new",
      output: {
        classification: "cosmetic",
        severity_suggestion: "routine_review",
        affected_provisions: [],
        summary: "The source changed; the notice provisions do not appear affected.",
      },
    });
    const user = userEvent.setup();
    render(<Monitor />);
    await expandChanged(user);

    // The cache is keyed by the previous:current hash pair.
    await waitFor(() =>
      expect(mockData.getTriageForPair).toHaveBeenCalledWith(SOURCE_A, "hash-old:hash-new")
    );
    const output = await screen.findByTestId("triage-output");
    expect(output.textContent).toContain("Cosmetic");
    expect(output.textContent).toContain("Routine review");
    expect(screen.queryByRole("button", { name: /run triage/i })).toBeNull();
    expect(mockData.requestTriage).not.toHaveBeenCalled();
  });

  it("runs triage on demand and renders the stored advisory output", async () => {
    mockData.requestTriage.mockResolvedValue({
      id: "t2",
      diff_hash_pair: "hash-old:hash-new",
      output: {
        classification: "substantive",
        severity_suggestion: "review_now",
        affected_provisions: ["Va. Code Ann. § 18.2-186.6(B)"],
        summary: "The source changed. Notice provisions may be affected.",
      },
    });
    const user = userEvent.setup();
    render(<Monitor />);
    await expandChanged(user);

    await user.click(await screen.findByRole("button", { name: /run triage/i }));
    await waitFor(() => expect(mockData.requestTriage).toHaveBeenCalledWith(SOURCE_A));

    const output = await screen.findByTestId("triage-output");
    expect(output.textContent).toContain("Substantive");
    expect(output.textContent).toContain("Review now");
    expect(output.textContent).toContain("Va. Code Ann. § 18.2-186.6(B)");
  });
});
