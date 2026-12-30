import { describe, it, expect, vi } from "vitest";
import {
  makeRemote,
  makeCoalescedRefresh,
  pushEntries,
  refreshFromRemote,
  PENDING_STORAGE_KEY,
  loadPendingOps,
  savePendingOps,
  applyPendingOps,
  recordPendingOp,
  initialLoad,
  handleSaveEffect,
} from "../src/sync.js";

const URL_BASE = "https://example.test";
const ok = (body) => ({ ok: true, status: 200, json: async () => body });
const bad = (status) => ({ ok: false, status, json: async () => ({}) });

describe("makeRemote", () => {
  it("GETs /api/data with the app key", async () => {
    const f = vi.fn().mockResolvedValue(ok({ entries: [] }));
    const { fetchData } = makeRemote(URL_BASE, "k", f);
    expect(await fetchData()).toEqual({ entries: [] });
    expect(f).toHaveBeenCalledWith(`${URL_BASE}/api/data`, { headers: { "X-App-Key": "k" } });
  });

  it("PUTs entries to /api/data with the app key", async () => {
    const f = vi.fn().mockResolvedValue(ok({ updated: "t" }));
    const { putData } = makeRemote(URL_BASE, "k", f);
    await putData([{ week: 1 }]);
    const [url, init] = f.mock.calls[0];
    expect(url).toBe(`${URL_BASE}/api/data`);
    expect(init.method).toBe("PUT");
    expect(init.headers).toEqual({ "Content-Type": "application/json", "X-App-Key": "k" });
    expect(JSON.parse(init.body)).toEqual({ entries: [{ week: 1 }] });
  });

  it("fetchData throws on a non-ok status", async () => {
    const { fetchData } = makeRemote(URL_BASE, "k", vi.fn().mockResolvedValue(bad(401)));
    await expect(fetchData()).rejects.toThrow("GET 401");
  });

  it("putData throws on a non-ok status", async () => {
    const { putData } = makeRemote(URL_BASE, "k", vi.fn().mockResolvedValue(bad(500)));
    await expect(putData([])).rejects.toThrow("PUT 500");
  });

  it("fetchData and putData reject on non-JSON 200 body", async () => {
    const nonJson = { ok: true, status: 200, json: async () => { throw new SyntaxError("Unexpected token"); } };
    const { fetchData, putData } = makeRemote(URL_BASE, "k", vi.fn().mockResolvedValue(nonJson));
    await expect(fetchData()).rejects.toThrow(SyntaxError);
    await expect(putData([])).rejects.toThrow(SyntaxError);
  });
});

describe("pushEntries", () => {
  const mkState = (overrides = {}) => ({
    lastSyncedRef: { current: null },
    dirtyRef: { current: true },
    pendingWriteRef: { current: false },
    saveSeqRef: { current: 0 },
    inFlightRef: { current: null },
    setSyncStatus: vi.fn(),
    ...overrides,
  });

  it("records a successful push", async () => {
    const state = mkState();
    await pushEntries(vi.fn().mockResolvedValue({ updated: "2026-01-01" }), [], state);
    expect(state.setSyncStatus).toHaveBeenLastCalledWith("synced");
    expect(state.lastSyncedRef.current).toBe("2026-01-01");
    expect(state.dirtyRef.current).toBe(false);
    expect(state.pendingWriteRef.current).toBe(false);
  });

  it("keeps dirty and reports offline on failure", async () => {
    const state = mkState();
    await pushEntries(vi.fn().mockRejectedValue(new Error("PUT 500")), [], state);
    expect(state.setSyncStatus).toHaveBeenLastCalledWith("offline");
    expect(state.dirtyRef.current).toBe(true);
    expect(state.pendingWriteRef.current).toBe(false);
  });

  it("preserves lastSyncedRef when response lacks updated and tolerates null response", async () => {
    const state = mkState({ lastSyncedRef: { current: "2026-01-01" } });
    await pushEntries(vi.fn().mockResolvedValue({ updated: null }), [{ week: 1 }], state);
    expect(state.lastSyncedRef.current).toBe("2026-01-01");
    expect(state.setSyncStatus).toHaveBeenLastCalledWith("synced");

    await pushEntries(vi.fn().mockResolvedValue(null), [{ week: 1 }], state);
    expect(state.lastSyncedRef.current).toBe("2026-01-01");
    expect(state.setSyncStatus).toHaveBeenLastCalledWith("synced");
  });

  it("keeps dirty and pendingWrite true when a newer edit occurs while PUT is in flight", async () => {
    const state = mkState({ saveSeqRef: { current: 1 } });
    let resolveFirst;
    const putData = vi
      .fn()
      .mockImplementationOnce(() => new Promise((r) => { resolveFirst = r; }))
      .mockResolvedValueOnce({ updated: "2026-01-02" });

    const firstPush = pushEntries(putData, [{ week: 1 }], state);
    // Simulate a second edit scheduled while the first PUT is in flight.
    state.saveSeqRef.current = 2;
    state.dirtyRef.current = true;
    state.pendingWriteRef.current = true;

    resolveFirst({ updated: "2026-01-01" });
    await firstPush;

    expect(state.dirtyRef.current).toBe(true);
    expect(state.pendingWriteRef.current).toBe(true);
    expect(state.setSyncStatus).not.toHaveBeenCalledWith("synced");

    // Second push sends the second edit and clears dirty/pendingWrite.
    await pushEntries(putData, [{ week: 1 }, { week: 2 }], state);
    expect(putData).toHaveBeenNthCalledWith(2, [{ week: 1 }, { week: 2 }]);
    expect(state.dirtyRef.current).toBe(false);
    expect(state.pendingWriteRef.current).toBe(false);
    expect(state.setSyncStatus).toHaveBeenLastCalledWith("synced");
  });

  it("serializes overlapping pushes so the second PUT waits for the first", async () => {
    const state = mkState({ saveSeqRef: { current: 1 } });
    let resolveFirst;
    let resolveSecond;
    const order = [];
    const putData = vi
      .fn()
      .mockImplementationOnce(() => {
        order.push("start-1");
        return new Promise((r) => { resolveFirst = r; });
      })
      .mockImplementationOnce(() => {
        order.push("start-2");
        return new Promise((r) => { resolveSecond = r; });
      });

    const firstPush = pushEntries(putData, [{ week: 1 }], state);
    // Second edit happens and its timer fires while first PUT is still in flight.
    state.saveSeqRef.current = 2;
    const secondPush = pushEntries(putData, [{ week: 1 }, { week: 2 }], state);

    // Second PUT must not have started yet.
    expect(order).toEqual(["start-1"]);

    resolveFirst({ updated: "2026-01-01" });
    await firstPush;
    // First push saw newer seq, so it must not clear dirty/pending or report synced.
    expect(state.dirtyRef.current).toBe(true);
    expect(state.pendingWriteRef.current).toBe(true);
    expect(state.setSyncStatus).not.toHaveBeenCalledWith("synced");

    // Now second PUT should have started.
    expect(order).toEqual(["start-1", "start-2"]);
    resolveSecond({ updated: "2026-01-02" });
    await secondPush;

    expect(state.dirtyRef.current).toBe(false);
    expect(state.pendingWriteRef.current).toBe(false);
    expect(state.lastSyncedRef.current).toBe("2026-01-02");
    expect(state.setSyncStatus).toHaveBeenLastCalledWith("synced");
  });
});

describe("refreshFromRemote", () => {
  const mkState = (overrides = {}) => ({
    lastSyncedRef: { current: null },
    dirtyRef: { current: false },
    pendingWriteRef: { current: false },
    setSyncStatus: vi.fn(),
    ...overrides,
  });

  it("does not fetch when a write is pending", async () => {
    const state = mkState({ pendingWriteRef: { current: true } });
    const fetchData = vi.fn();
    const putData = vi.fn();
    await refreshFromRemote(
      { fetchData, putData, getEntries: () => [], applyRemote: vi.fn() },
      state,
    );
    expect(fetchData).not.toHaveBeenCalled();
    expect(putData).not.toHaveBeenCalled();
    expect(state.setSyncStatus).not.toHaveBeenCalled();
  });

  it("pushes dirty entries without fetching", async () => {
    const state = mkState({ dirtyRef: { current: true } });
    const fetchData = vi.fn();
    const putData = vi.fn().mockResolvedValue({ updated: "2026-03-01" });
    const entries = [{ week: 1, luke: 5 }];
    await refreshFromRemote(
      { fetchData, putData, getEntries: () => entries, applyRemote: vi.fn() },
      state,
    );
    expect(fetchData).not.toHaveBeenCalled();
    expect(putData).toHaveBeenCalledWith(entries);
    expect(state.setSyncStatus).toHaveBeenCalledWith("syncing…");
    expect(state.setSyncStatus).toHaveBeenLastCalledWith("synced");
    expect(state.lastSyncedRef.current).toBe("2026-03-01");
    expect(state.dirtyRef.current).toBe(false);
  });

  it("applies remote entries and updates lastSynced when remote is newer", async () => {
    const state = mkState({ lastSyncedRef: { current: "2026-01-01" } });
    const remoteEntries = [{ week: 1, luke: 6 }];
    const fetchData = vi.fn().mockResolvedValue({ updated: "2026-01-02", entries: remoteEntries });
    const applyRemote = vi.fn();
    await refreshFromRemote(
      { fetchData, putData: vi.fn(), getEntries: () => [], applyRemote },
      state,
    );
    expect(applyRemote).toHaveBeenCalledWith(remoteEntries);
    expect(state.lastSyncedRef.current).toBe("2026-01-02");
    expect(state.setSyncStatus).toHaveBeenCalledWith("synced");
  });

  it("does not call applyRemote when updated matches lastSynced", async () => {
    const state = mkState({ lastSyncedRef: { current: "2026-01-01" } });
    const fetchData = vi.fn().mockResolvedValue({ updated: "2026-01-01", entries: [{ week: 1 }] });
    const applyRemote = vi.fn();
    await refreshFromRemote(
      { fetchData, putData: vi.fn(), getEntries: () => [], applyRemote },
      state,
    );
    expect(applyRemote).not.toHaveBeenCalled();
    expect(state.lastSyncedRef.current).toBe("2026-01-01");
    expect(state.setSyncStatus).toHaveBeenCalledWith("synced");
  });

  it("sets status to offline when fetch fails", async () => {
    const state = mkState();
    const fetchData = vi.fn().mockRejectedValue(new Error("network error"));
    const applyRemote = vi.fn();
    await refreshFromRemote(
      { fetchData, putData: vi.fn(), getEntries: () => [], applyRemote },
      state,
    );
    expect(applyRemote).not.toHaveBeenCalled();
    expect(state.setSyncStatus).toHaveBeenCalledWith("offline");
  });

  it("does not update state or call applyRemote when cancelled", async () => {
    let cancelled = false;
    const state = mkState({ lastSyncedRef: { current: "2026-01-01" } });
    const fetchData = vi.fn().mockImplementation(async () => {
      cancelled = true;
      return { updated: "2026-01-02", entries: [{ week: 1 }] };
    });
    const applyRemote = vi.fn();
    await refreshFromRemote(
      {
        fetchData,
        putData: vi.fn(),
        getEntries: () => [],
        applyRemote,
        isCancelled: () => cancelled,
      },
      state,
    );
    expect(applyRemote).not.toHaveBeenCalled();
    expect(state.lastSyncedRef.current).toBe("2026-01-01");
    expect(state.setSyncStatus).not.toHaveBeenCalled();

    let rejectCancelled = false;
    const failingFetch = vi.fn().mockImplementation(async () => {
      rejectCancelled = true;
      throw new Error("network error");
    });
    await refreshFromRemote(
      {
        fetchData: failingFetch,
        putData: vi.fn(),
        getEntries: () => [],
        applyRemote,
        isCancelled: () => rejectCancelled,
      },
      state,
    );
    expect(state.setSyncStatus).not.toHaveBeenCalled();
  });

  it("does not call setSyncStatus when cancelled during dirty push", async () => {
    let cancelled = false;
    const state = mkState({ dirtyRef: { current: true } });
    const putData = vi.fn().mockImplementation(async () => {
      cancelled = true;
      return { updated: "2026-03-01" };
    });
    await refreshFromRemote(
      {
        fetchData: vi.fn(),
        putData,
        getEntries: () => [{ week: 1 }],
        applyRemote: vi.fn(),
        isCancelled: () => cancelled,
      },
      state,
    );
    expect(state.setSyncStatus).toHaveBeenCalledWith("syncing…");
    expect(state.setSyncStatus).not.toHaveBeenCalledWith("synced");

    let rejectCancelled = false;
    const failingState = mkState({ dirtyRef: { current: true } });
    const failingPut = vi.fn().mockImplementation(async () => {
      rejectCancelled = true;
      throw new Error("network error");
    });
    await refreshFromRemote(
      {
        fetchData: vi.fn(),
        putData: failingPut,
        getEntries: () => [{ week: 1 }],
        applyRemote: vi.fn(),
        isCancelled: () => rejectCancelled,
      },
      failingState,
    );
    expect(failingState.setSyncStatus).toHaveBeenCalledWith("syncing…");
    expect(failingState.setSyncStatus).not.toHaveBeenCalledWith("offline");
  });

  it("ignores null, non-array entries, and missing updated without crashing", async () => {
    const applyRemote = vi.fn();
    for (const payload of [
      null,
      { updated: "2026-01-02", entries: "not-an-array" },
      { entries: [{ week: 1 }] },
    ]) {
      const state = mkState({ lastSyncedRef: { current: "2026-01-01" } });
      await refreshFromRemote(
        {
          fetchData: vi.fn().mockResolvedValue(payload),
          putData: vi.fn(),
          getEntries: () => [],
          applyRemote,
        },
        state,
      );
      expect(applyRemote).not.toHaveBeenCalled();
      expect(state.lastSyncedRef.current).toBe("2026-01-01");
      expect(state.setSyncStatus).toHaveBeenCalledWith("synced");
    }
  });

  it("does not overwrite local edit if a write starts while fetchData is in flight", async () => {
    const state = mkState({ lastSyncedRef: { current: "2026-01-01" } });
    let resolveFetch;
    const fetchData = vi.fn().mockImplementation(
      () => new Promise((r) => { resolveFetch = r; }),
    );
    const applyRemote = vi.fn();
    const refreshPromise = refreshFromRemote(
      { fetchData, putData: vi.fn(), getEntries: () => [], applyRemote },
      state,
    );

    // User edits while fetchData is in flight.
    state.pendingWriteRef.current = true;
    state.dirtyRef.current = true;

    resolveFetch({ updated: "2026-01-02", entries: [{ week: 1, luke: 9 }] });
    await refreshPromise;

    expect(applyRemote).not.toHaveBeenCalled();
    expect(state.lastSyncedRef.current).toBe("2026-01-01");
    expect(state.setSyncStatus).not.toHaveBeenCalledWith("synced");
  });
});

describe("makeCoalescedRefresh", () => {
  it("runs fn once for two back-to-back calls and returns the same promise", async () => {
    const fn = vi.fn().mockResolvedValue("ok");
    const refresh = makeCoalescedRefresh(fn);
    const first = refresh();
    const second = refresh();
    expect(second).toBe(first);
    await expect(first).resolves.toBe("ok");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("returns the in-flight promise to a call made while one is in flight", async () => {
    let resolve;
    const fn = vi
      .fn()
      .mockImplementation(() => new Promise((r) => { resolve = r; }));
    const refresh = makeCoalescedRefresh(fn);
    const first = refresh();
    const second = refresh();
    expect(second).toBe(first);
    expect(fn).toHaveBeenCalledTimes(1);
    resolve("done");
    await expect(first).resolves.toBe("done");
    await expect(second).resolves.toBe("done");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("skips a call within minIntervalMs and runs fn again after it (injected now)", async () => {
    let now = 0;
    const fn = vi.fn().mockResolvedValue("ok");
    const refresh = makeCoalescedRefresh(fn, { minIntervalMs: 2000, now: () => now });
    await refresh();
    expect(fn).toHaveBeenCalledTimes(1);
    const skipped = refresh();
    expect(skipped).toBeUndefined();
    expect(fn).toHaveBeenCalledTimes(1);
    now += 2000;
    await refresh();
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("does not stay stuck after fn rejects", async () => {
    let now = 0;
    const fn = vi.fn().mockRejectedValueOnce(new Error("boom")).mockResolvedValue("ok");
    const refresh = makeCoalescedRefresh(fn, { minIntervalMs: 2000, now: () => now });
    let err;
    try {
      await refresh();
    } catch (e) {
      err = e;
    }
    expect(err?.message).toBe("boom");
    now += 2000;
    expect(await refresh()).toBe("ok");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("handles a fn that returns undefined without throwing", async () => {
    let now = 0;
    const fn = vi.fn(() => undefined);
    const refresh = makeCoalescedRefresh(fn, { minIntervalMs: 2000, now: () => now });
    await expect(refresh()).resolves.toBeUndefined();
    expect(refresh()).toBeUndefined();
    expect(fn).toHaveBeenCalledTimes(1);
    now += 2000;
    await expect(refresh()).resolves.toBeUndefined();
    expect(fn).toHaveBeenCalledTimes(2);
  });
});

const mkMemoryStorage = (initial = {}) => {
  const store = new Map(Object.entries(initial));
  return {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
  };
};

const mkFullState = (overrides = {}) => ({
  lastSyncedRef: { current: null },
  hasLoadedRef: { current: false },
  skipNextSaveRef: { current: false },
  dirtyRef: { current: false },
  pendingWriteRef: { current: false },
  saveSeqRef: { current: 0 },
  inFlightRef: { current: null },
  pendingOpsRef: { current: [] },
  storage: mkMemoryStorage(),
  setSyncStatus: vi.fn(),
  ...overrides,
});

describe("applyPendingOps", () => {
  it("returns sorted copy for an empty op list", () => {
    const entries = [{ week: 12, luke: 10 }, { week: 8, luke: 5 }];
    const result = applyPendingOps(entries, []);
    expect(result).toEqual([{ week: 8, luke: 5 }, { week: 12, luke: 10 }]);
    expect(result).not.toBe(entries);
  });

  it("adds a new row and sorts by week", () => {
    const entries = [{ week: 8, luke: 5 }, { week: 12, luke: 10 }];
    const result = applyPendingOps(entries, [
      { op: "add", entry: { week: 10, luke: 7.5, leia: 6.5 } },
    ]);
    expect(result).toEqual([
      { week: 8, luke: 5 },
      { week: 10, luke: 7.5, leia: 6.5 },
      { week: 12, luke: 10 },
    ]);
  });

  it("deletes a matching row", () => {
    const entries = [
      { week: 8, luke: 5 },
      { week: 10, luke: 7.5, leia: 6.5 },
    ];
    const result = applyPendingOps(entries, [
      { op: "delete", entry: { week: 10, luke: 7.5, leia: 6.5 } },
    ]);
    expect(result).toEqual([{ week: 8, luke: 5 }]);
  });

  it("skips add if an identical row is already present", () => {
    const entries = [{ week: 10, luke: 7.5, leia: 6.5 }];
    const result = applyPendingOps(entries, [
      { op: "add", entry: { week: 10, luke: 7.5, leia: 6.5 } },
    ]);
    expect(result).toEqual([{ week: 10, luke: 7.5, leia: 6.5 }]);
  });

  it("does nothing when deleting a row with no match", () => {
    const entries = [{ week: 8, luke: 5 }];
    const result = applyPendingOps(entries, [
      { op: "delete", entry: { week: 10, luke: 7.5 } },
    ]);
    expect(result).toEqual([{ week: 8, luke: 5 }]);
  });

  it("handles add then delete of the same row", () => {
    const entries = [{ week: 8, luke: 5 }];
    const row = { week: 10, luke: 7.5 };
    const result = applyPendingOps(entries, [
      { op: "add", entry: row },
      { op: "delete", entry: row },
    ]);
    expect(result).toEqual([{ week: 8, luke: 5 }]);
  });
});

describe("pending ops storage", () => {
  it("saves and loads pending ops under puppy-weights:pending:v1", () => {
    expect(PENDING_STORAGE_KEY).toBe("puppy-weights:pending:v1");
    const storage = mkMemoryStorage();
    const ops = [{ op: "add", entry: { week: 10, luke: 8 } }];
    savePendingOps(ops, storage);
    expect(loadPendingOps(storage)).toEqual(ops);
  });

  it("returns empty list on malformed or non-array content or storage errors", () => {
    expect(loadPendingOps(mkMemoryStorage({ [PENDING_STORAGE_KEY]: "{bad json" }))).toEqual([]);
    expect(loadPendingOps(mkMemoryStorage({ [PENDING_STORAGE_KEY]: '{"a":1}' }))).toEqual([]);
    const broken = {
      getItem: () => { throw new Error("quota"); },
      setItem: () => { throw new Error("quota"); },
    };
    expect(loadPendingOps(broken)).toEqual([]);
    expect(() => savePendingOps([], broken)).not.toThrow();
  });
});

describe("sync race and offline regressions (defects 1-5)", () => {
  it("defect 1: edit before first load resolves is preserved and included in next PUT", async () => {
    const state = mkFullState();
    let resolveFetch;
    const fetchData = vi.fn().mockImplementation(
      () => new Promise((r) => { resolveFetch = r; }),
    );
    const putData = vi.fn().mockResolvedValue({ updated: "t2" });
    let entries = [{ week: 8, luke: 5 }];
    const applyRemote = vi.fn((next) => {
      state.skipNextSaveRef.current = true;
      entries = next;
    });

    const loadPromise = initialLoad({ fetchData, putData, applyRemote }, state);

    // User adds a weight before initial GET finishes.
    const newEntry = { week: 9, luke: 6 };
    recordPendingOp({ op: "add", entry: newEntry }, state, state.storage);
    entries = [...entries, newEntry];
    handleSaveEffect({ putData, getEntries: () => entries, scheduleSave: (fn) => fn() }, state);
    expect(putData).not.toHaveBeenCalled();

    // Initial GET resolves with remote data (which does not have week 9 yet).
    resolveFetch({ updated: "t1", entries: [{ week: 8, luke: 5 }, { week: 10, luke: 7 }] });
    await loadPromise;

    expect(entries).toEqual([
      { week: 8, luke: 5 },
      { week: 9, luke: 6 },
      { week: 10, luke: 7 },
    ]);
    expect(putData).toHaveBeenCalledTimes(1);
    expect(putData).toHaveBeenCalledWith(entries);
    expect(state.pendingOpsRef.current).toEqual([]);
  });

  it("defect 2: no PUT before a GET succeeds; after failed first load, refresh PUTs remote + pending", async () => {
    const state = mkFullState();
    const fetchData = vi
      .fn()
      .mockRejectedValueOnce(new Error("network down"))
      .mockResolvedValueOnce({
        updated: "t1",
        entries: [{ week: 8, luke: 5 }, { week: 10, luke: 7 }],
      });
    const putData = vi.fn().mockResolvedValue({ updated: "t2" });
    let entries = [{ week: 8, luke: 5 }];
    const applyRemote = vi.fn((next) => {
      state.skipNextSaveRef.current = true;
      entries = next;
    });

    // First load fails.
    await initialLoad({ fetchData, putData, applyRemote }, state);
    expect(state.hasLoadedRef.current).toBe(false);
    expect(state.setSyncStatus).toHaveBeenLastCalledWith("offline");

    // User adds a weight while still never having loaded.
    const newEntry = { week: 11, leia: 8 };
    recordPendingOp({ op: "add", entry: newEntry }, state, state.storage);
    entries = [...entries, newEntry];
    handleSaveEffect({ putData, getEntries: () => entries, scheduleSave: (fn) => fn() }, state);
    expect(putData).not.toHaveBeenCalled();

    // Focus refresh runs: must GET (not PUT stale local list), merge, and then PUT.
    await refreshFromRemote(
      { fetchData, putData, getEntries: () => entries, applyRemote },
      state,
    );

    expect(fetchData).toHaveBeenCalledTimes(2);
    expect(state.hasLoadedRef.current).toBe(true);
    expect(entries).toEqual([
      { week: 8, luke: 5 },
      { week: 10, luke: 7 },
      { week: 11, leia: 8 },
    ]);
    expect(putData).toHaveBeenCalledTimes(1);
    expect(putData).toHaveBeenCalledWith(entries);
    expect(state.pendingOpsRef.current).toEqual([]);
  });

  it("defect 2b: response with updated: null and entries: [] counts as loaded", async () => {
    const state = mkFullState();
    const fetchData = vi.fn().mockResolvedValue({ updated: null, entries: [] });
    const putData = vi.fn().mockResolvedValue({ updated: "t1" });
    let entries = [{ week: 8, luke: 5 }];
    const applyRemote = vi.fn((next) => { entries = next; });

    await initialLoad({ fetchData, putData, applyRemote }, state);
    expect(state.hasLoadedRef.current).toBe(true);
    expect(entries).toEqual([]);
    expect(state.setSyncStatus).toHaveBeenLastCalledWith("synced");
  });

  it("defect 3: pending edits survive reload and are cleared after successful PUT", async () => {
    const sharedStorage = mkMemoryStorage();
    const state1 = mkFullState({ hasLoadedRef: { current: true }, storage: sharedStorage });
    const failingPut = vi.fn().mockRejectedValue(new Error("offline"));
    const added = { week: 12, luke: 9 };

    recordPendingOp({ op: "add", entry: added }, state1, sharedStorage);
    let entries1 = [{ week: 8, luke: 5 }, added];
    handleSaveEffect(
      { putData: failingPut, getEntries: () => entries1, scheduleSave: (fn) => fn() },
      state1,
    );
    await state1.inFlightRef.current;
    expect(state1.setSyncStatus).toHaveBeenLastCalledWith("offline");
    expect(loadPendingOps(sharedStorage)).toEqual([{ op: "add", entry: added }]);

    // Simulate reload: new state reads pending ops from sharedStorage.
    const state2 = mkFullState({
      storage: sharedStorage,
      pendingOpsRef: { current: loadPendingOps(sharedStorage) },
    });
    const fetchData = vi.fn().mockResolvedValue({ updated: "t1", entries: [{ week: 8, luke: 5 }] });
    const okPut = vi.fn().mockResolvedValue({ updated: "t2" });
    let entries2 = [];
    const applyRemote = vi.fn((next) => { entries2 = next; });

    await initialLoad({ fetchData, putData: okPut, applyRemote }, state2);
    expect(entries2).toEqual([{ week: 8, luke: 5 }, added]);
    expect(okPut).toHaveBeenCalledWith([{ week: 8, luke: 5 }, added]);
    expect(state2.pendingOpsRef.current).toEqual([]);
    expect(loadPendingOps(sharedStorage)).toEqual([]);
  });

  it("defect 4: slow GET started before an edit is discarded when that edit's PUT finishes first", async () => {
    const state = mkFullState({
      hasLoadedRef: { current: true },
      lastSyncedRef: { current: "t0a" },
    });
    let resolveGet;
    const fetchData = vi.fn().mockImplementation(
      () => new Promise((r) => { resolveGet = r; }),
    );
    const putData = vi.fn().mockResolvedValue({ updated: "t1" });
    let entries = [{ week: 8, luke: 5 }];
    const applyRemote = vi.fn((next) => { entries = next; });

    // Slow GET starts.
    const getPromise = refreshFromRemote(
      { fetchData, putData, getEntries: () => entries, applyRemote },
      state,
    );

    // Edit starts and its PUT finishes while GET is still in flight.
    const newEntry = { week: 9, luke: 6 };
    recordPendingOp({ op: "add", entry: newEntry }, state, state.storage);
    entries = [...entries, newEntry];
    handleSaveEffect({ putData, getEntries: () => entries, scheduleSave: (fn) => fn() }, state);
    await state.inFlightRef.current;

    expect(state.pendingWriteRef.current).toBe(false);
    expect(state.dirtyRef.current).toBe(false);
    expect(state.lastSyncedRef.current).toBe("t1");

    // Now slow GET resolves with stale data.
    resolveGet({ updated: "t0b", entries: [{ week: 8, luke: 5 }] });
    await getPromise;

    expect(applyRemote).not.toHaveBeenCalled();
    expect(state.lastSyncedRef.current).toBe("t1");
    expect(entries).toEqual([{ week: 8, luke: 5 }, newEntry]);
  });

  it("defect 5: remote apply before first load settles does not skip the next local edit", async () => {
    const state = mkFullState();
    let rejectInitialGet;
    const initialFetch = vi.fn().mockImplementation(
      () => new Promise((_, rej) => { rejectInitialGet = rej; }),
    );
    const refreshFetch = vi.fn().mockResolvedValue({
      updated: "t1",
      entries: [{ week: 8, luke: 5 }],
    });
    const putData = vi.fn().mockResolvedValue({ updated: "t2" });
    let entries = [];
    const applyRemote = vi.fn((next) => {
      state.skipNextSaveRef.current = true;
      entries = next;
    });

    const loadPromise = initialLoad({ fetchData: initialFetch, putData, applyRemote }, state);

    // Focus refresh applies remote data before initial load settles.
    await refreshFromRemote(
      { fetchData: refreshFetch, putData, getEntries: () => entries, applyRemote },
      state,
    );
    // Save effect runs for the remote apply (simulated with hasLoadedRef temporarily false or true):
    handleSaveEffect({ putData, getEntries: () => entries, scheduleSave: (fn) => fn() }, state);
    expect(state.skipNextSaveRef.current).toBe(false);

    // Initial load then fails.
    rejectInitialGet(new Error("timeout"));
    await loadPromise;

    // Next real local edit must NOT be skipped.
    const added = { week: 9, luke: 6 };
    recordPendingOp({ op: "add", entry: added }, state, state.storage);
    entries = [...entries, added];
    handleSaveEffect({ putData, getEntries: () => entries, scheduleSave: (fn) => fn() }, state);
    await state.inFlightRef.current;

    expect(putData).toHaveBeenCalledWith([{ week: 8, luke: 5 }, added]);
  });

  it("discards a concurrent pre-load refresh GET when initialLoad already loaded and pushed", async () => {
    const state = mkFullState();
    let resolveInitialGet;
    let resolveRefreshGet;
    const fetchData = vi
      .fn()
      .mockImplementationOnce(() => new Promise((r) => { resolveInitialGet = r; }))
      .mockImplementationOnce(() => new Promise((r) => { resolveRefreshGet = r; }));
    const putData = vi.fn().mockResolvedValue({ updated: "t1" });
    let entries = [{ week: 8, luke: 5 }];
    const applyRemote = vi.fn((next) => {
      state.skipNextSaveRef.current = true;
      entries = next;
    });

    // Both initialLoad and a focus refresh GET start while hasLoadedRef is false.
    const loadPromise = initialLoad({ fetchData, putData, applyRemote }, state);
    const refreshPromise = refreshFromRemote(
      { fetchData, putData, getEntries: () => entries, applyRemote },
      state,
    );

    // User adds week 9 while both GETs are in flight.
    const added = { week: 9, luke: 6 };
    recordPendingOp({ op: "add", entry: added }, state, state.storage);
    entries = [...entries, added];

    // initialLoad resolves, merges week 9, PUTs successfully (t1), and clears pending ops.
    resolveInitialGet({ updated: "t0", entries: [{ week: 8, luke: 5 }] });
    await loadPromise;

    expect(state.hasLoadedRef.current).toBe(true);
    expect(entries).toEqual([{ week: 8, luke: 5 }, added]);
    expect(state.lastSyncedRef.current).toBe("t1");
    expect(state.pendingOpsRef.current).toEqual([]);

    // The second GET (started before the PUT) resolves with stale week 8 only.
    resolveRefreshGet({ updated: "t0", entries: [{ week: 8, luke: 5 }] });
    await refreshPromise;

    expect(entries).toEqual([{ week: 8, luke: 5 }, added]);
    expect(state.lastSyncedRef.current).toBe("t1");
    expect(putData).toHaveBeenCalledTimes(1);
    expect(applyRemote).toHaveBeenCalledTimes(1);
  });
});
