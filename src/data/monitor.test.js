// Monitor data-layer contracts (stage 2, JDC rulings 2026-08-30), against a
// mocked Supabase client. The load-bearing one is acknowledge(): it appends
// the audit row FIRST, then promotes the acknowledged hash to baseline by
// resetting diff_status — guarded on content_hash so an ack of an older
// change can never clear a newer one — and a failed audit insert never
// reaches the promotion step.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { supabaseMock } = vi.hoisted(() => ({
  supabaseMock: { from: vi.fn() },
}));
vi.mock("../lib/supabase.js", () => ({ supabase: supabaseMock }));
vi.mock("../auth/session.js", () => ({
  getSession: vi.fn(() =>
    Promise.resolve({ data: { session: { access_token: "tok-1" } } })
  ),
}));

import { listMonitorSourceState, acknowledge, getTriageForPair } from "./monitor.js";

function makeQuery(result) {
  const q = {
    select: vi.fn(() => q),
    insert: vi.fn(() => q),
    update: vi.fn(() => q),
    eq: vi.fn(() => q),
    order: vi.fn(() => q),
    limit: vi.fn(() => Promise.resolve(result)),
    single: vi.fn(() => Promise.resolve(result)),
    maybeSingle: vi.fn(() => Promise.resolve(result)),
    then: (resolve, reject) => Promise.resolve(result).then(resolve, reject),
  };
  return q;
}

beforeEach(() => {
  supabaseMock.from.mockReset();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("listMonitorSourceState", () => {
  it("selects the state columns ordered by registry id", async () => {
    const rows = [{ registry_id: "aa", diff_status: "unchanged" }];
    const query = makeQuery({ data: rows, error: null });
    supabaseMock.from.mockReturnValue(query);

    const result = await listMonitorSourceState();
    expect(supabaseMock.from).toHaveBeenCalledWith("monitor_source_state");
    expect(query.select).toHaveBeenCalledWith(expect.stringContaining("current_content"));
    expect(query.order).toHaveBeenCalledWith("registry_id");
    expect(result).toEqual(rows);
  });
});

describe("acknowledge", () => {
  const args = {
    registryId: "va-ag",
    acknowledgedHash: "hash-new",
    disposition: "reverified",
    note: "Amendment landed in d05f61b.",
    userId: "user-1",
  };

  it("appends the audit row, then resets diff_status guarded on the acknowledged hash", async () => {
    const ackQuery = makeQuery({ data: null, error: null });
    const updateQuery = makeQuery({ data: [{ registry_id: "va-ag", diff_status: "unchanged" }], error: null });
    supabaseMock.from
      .mockReturnValueOnce(ackQuery)
      .mockReturnValueOnce(updateQuery);

    const result = await acknowledge(args);

    expect(supabaseMock.from).toHaveBeenNthCalledWith(1, "monitor_acknowledgments");
    expect(ackQuery.insert).toHaveBeenCalledWith({
      registry_id: "va-ag",
      acknowledged_hash: "hash-new",
      disposition: "reverified",
      note: "Amendment landed in d05f61b.",
      acknowledged_by: "user-1",
    });

    expect(supabaseMock.from).toHaveBeenNthCalledWith(2, "monitor_source_state");
    expect(updateQuery.update).toHaveBeenCalledWith({ diff_status: "unchanged" });
    // The promotion is guarded on BOTH the id and the acknowledged hash.
    expect(updateQuery.eq).toHaveBeenCalledWith("registry_id", "va-ag");
    expect(updateQuery.eq).toHaveBeenCalledWith("content_hash", "hash-new");
    expect(result).toEqual({ promoted: true });
  });

  it("reports promoted: false when the guarded update matches no row (a newer change landed)", async () => {
    const ackQuery = makeQuery({ data: null, error: null });
    const updateQuery = makeQuery({ data: [], error: null });
    supabaseMock.from.mockReturnValueOnce(ackQuery).mockReturnValueOnce(updateQuery);

    const result = await acknowledge(args);
    expect(result).toEqual({ promoted: false });
  });

  it("null-normalizes an empty note", async () => {
    const ackQuery = makeQuery({ data: null, error: null });
    const updateQuery = makeQuery({ data: [], error: null });
    supabaseMock.from.mockReturnValueOnce(ackQuery).mockReturnValueOnce(updateQuery);

    await acknowledge({ ...args, note: "" });
    expect(ackQuery.insert).toHaveBeenCalledWith(expect.objectContaining({ note: null }));
  });

  it("never promotes when the audit insert fails", async () => {
    const ackQuery = makeQuery({ data: null, error: new Error("insert denied") });
    supabaseMock.from.mockReturnValueOnce(ackQuery);

    await expect(acknowledge(args)).rejects.toThrow("insert denied");
    // The audit record is the precondition: no second table touch.
    expect(supabaseMock.from).toHaveBeenCalledTimes(1);
  });
});

describe("getTriageForPair", () => {
  it("returns the newest cached triage row for the pair, or null", async () => {
    const row = { id: "t1", diff_hash_pair: "a:b", output: { classification: "cosmetic" } };
    const query = makeQuery({ data: [row], error: null });
    supabaseMock.from.mockReturnValue(query);

    const result = await getTriageForPair("va-ag", "a:b");
    expect(supabaseMock.from).toHaveBeenCalledWith("monitor_triage");
    expect(query.eq).toHaveBeenCalledWith("registry_id", "va-ag");
    expect(query.eq).toHaveBeenCalledWith("diff_hash_pair", "a:b");
    expect(result).toEqual(row);

    supabaseMock.from.mockReturnValue(makeQuery({ data: [], error: null }));
    expect(await getTriageForPair("va-ag", "a:b")).toBeNull();
  });
});
