// Remote sync helpers: Worker requests and the shared "push local edits" routine.

export const PENDING_STORAGE_KEY = "puppy-weights:pending:v1";

const defaultStorage = () =>
  typeof localStorage !== "undefined" ? localStorage : null;

const isValidPendingOp = (item) =>
  Boolean(
    item &&
      (item.op === "add" || item.op === "delete") &&
      item.entry &&
      typeof item.entry === "object" &&
      typeof item.entry.week === "number",
  );

export const loadPendingOps = (storage = defaultStorage()) => {
  try {
    const raw = storage?.getItem(PENDING_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(isValidPendingOp) : [];
  } catch {
    return [];
  }
};

export const savePendingOps = (ops, storage = defaultStorage()) => {
  try {
    storage?.setItem(PENDING_STORAGE_KEY, JSON.stringify(ops));
  } catch {}
};

const sameEntry = (a, b) =>
  a.week === b.week &&
  (a.luke ?? null) === (b.luke ?? null) &&
  (a.leia ?? null) === (b.leia ?? null);

// Replays pending add/delete ops in order on top of remote entries, sorted by week.
export const applyPendingOps = (entries, ops) => {
  const result = [...entries];
  for (const { op, entry } of ops) {
    if (op === "add") {
      if (!result.some((e) => sameEntry(e, entry))) {
        result.push(entry);
      }
    } else if (op === "delete") {
      const idx = result.findIndex((e) => sameEntry(e, entry));
      if (idx !== -1) {
        result.splice(idx, 1);
      }
    }
  }
  return result.sort((a, b) => a.week - b.week);
};

export const recordPendingOp = (
  op,
  state,
  storage = state?.storage ?? defaultStorage(),
) => {
  if (state.pendingOpsRef) {
    state.pendingOpsRef.current = [...state.pendingOpsRef.current, op];
    savePendingOps(state.pendingOpsRef.current, storage);
  }
  if (state.saveSeqRef) state.saveSeqRef.current += 1;
  if (state.dirtyRef) state.dirtyRef.current = true;
  if (state.skipNextSaveRef) state.skipNextSaveRef.current = false;
};

export const makeRemote = (workerUrl, appKey, fetchImpl = (...a) => fetch(...a)) => {
  const url = `${workerUrl}/api/data`;
  const fetchData = async () => {
    const res = await fetchImpl(url, { headers: { "X-App-Key": appKey } });
    if (!res.ok) throw new Error(`GET ${res.status}`);
    return res.json();
  };
  const putData = async (entries) => {
    const res = await fetchImpl(url, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-App-Key": appKey },
      body: JSON.stringify({ entries }),
    });
    if (!res.ok) throw new Error(`PUT ${res.status}`);
    return res.json();
  };
  return { fetchData, putData };
};

// Pushes entries to the Worker and records the outcome on the shared refs.
// state: { lastSyncedRef, dirtyRef, pendingWriteRef, setSyncStatus, saveSeqRef?, inFlightRef? }
export const pushEntries = async (putData, entries, state) => {
  const { lastSyncedRef, dirtyRef, pendingWriteRef, setSyncStatus, saveSeqRef, inFlightRef } = state;
  pendingWriteRef.current = true;
  const seqAtStart = saveSeqRef?.current ?? 0;

  const run = async () => {
    try {
      const res = await putData(entries);
      if (res?.updated) {
        lastSyncedRef.current = res.updated;
      }
      if ((saveSeqRef?.current ?? 0) === seqAtStart) {
        dirtyRef.current = false;
        if (state.pendingOpsRef) {
          state.pendingOpsRef.current = [];
          savePendingOps([], state.storage);
        }
        setSyncStatus("synced");
      }
    } catch {
      if ((saveSeqRef?.current ?? 0) === seqAtStart) {
        setSyncStatus("offline");
      }
    } finally {
      if ((saveSeqRef?.current ?? 0) === seqAtStart) {
        pendingWriteRef.current = false;
      }
    }
  };

  const prev = inFlightRef?.current;
  const next = (prev ? prev.then(run, run) : run()).finally(() => {
    if (inFlightRef && inFlightRef.current === next) {
      inFlightRef.current = null;
    }
  });
  if (inFlightRef) {
    inFlightRef.current = next;
  }
  await next;
};

// Coalesces refresh-like calls so overlapping or closely-spaced invocations
// (e.g. focus + visibilitychange firing together on tab return) collapse into
// a single remote GET:
// - a call made while one is in flight returns that call's promise;
// - a call starting within minIntervalMs of the last call's start is skipped;
// - a rejected fn never leaves the wrapper stuck (in-flight state clears on
//   settle, so the next call runs fn again).
export const makeCoalescedRefresh = (
  fn,
  { minIntervalMs = 2000, now = Date.now } = {},
) => {
  let inFlight = null;
  let lastStart = -Infinity;

  return (...args) => {
    if (inFlight) return inFlight;
    if (now() - lastStart < minIntervalMs) return undefined;
    lastStart = now();
    const promise = Promise.resolve(fn(...args));
    // The coalesced promise is the settled one: every caller shares it, and
    // nothing floats (a rejected fn is still observed by the caller).
    const settled = promise.finally(() => {
      if (inFlight === settled) inFlight = null;
    });
    inFlight = settled;
    return settled;
  };
};

const applyLoadedRemote = async (
  remote,
  { putData, applyRemote, isCancelled },
  state,
) => {
  const setSyncStatus = (status) => {
    if (!isCancelled?.()) {
      state.setSyncStatus(status);
    }
  };
  if (Array.isArray(remote?.entries)) {
    if (state.hasLoadedRef) state.hasLoadedRef.current = true;
    const pendingOps = state.pendingOpsRef?.current ?? [];
    const merged = pendingOps.length
      ? applyPendingOps(remote.entries, pendingOps)
      : remote.entries;
    state.lastSyncedRef.current = remote.updated || null;
    applyRemote(merged);
    if (pendingOps.length > 0) {
      state.dirtyRef.current = true;
      setSyncStatus("syncing…");
      await pushEntries(putData, merged, { ...state, setSyncStatus });
      return;
    }
  }
  setSyncStatus("synced");
};

// Initial remote load on mount — remote wins on hydration, with any pending
// local ops replayed on top and pushed.
export const initialLoad = async (
  { fetchData, putData, applyRemote, isCancelled },
  state,
) => {
  try {
    const remote = await fetchData();
    if (
      isCancelled?.() ||
      state.pendingWriteRef.current ||
      state.hasLoadedRef?.current
    ) {
      return;
    }
    await applyLoadedRemote(remote, { putData, applyRemote, isCancelled }, state);
  } catch {
    if (!isCancelled?.()) {
      state.setSyncStatus("offline");
    }
  }
};

// Handles the React save effect: clears skipNextSaveRef before checking
// hasLoadedRef so a remote apply never leaks a skip across a failed load.
export const handleSaveEffect = ({ putData, getEntries, scheduleSave }, state) => {
  if (state.skipNextSaveRef?.current) {
    state.skipNextSaveRef.current = false;
    return;
  }
  if (state.hasLoadedRef && !state.hasLoadedRef.current) return;

  state.saveSeqRef.current += 1;
  state.pendingWriteRef.current = true;
  state.dirtyRef.current = true;
  state.setSyncStatus("syncing…");
  scheduleSave(() => pushEntries(putData, getEntries(), state));
};

const applyRefreshUpdate = (remote, applyRemote, state) => {
  if (
    remote?.updated &&
    remote.updated !== state.lastSyncedRef.current &&
    Array.isArray(remote.entries)
  ) {
    applyRemote(remote.entries);
    state.lastSyncedRef.current = remote.updated;
  }
};

// Handles focus / visibility refresh: pushes unflushed local edits if dirty
// (once a remote load has succeeded), otherwise fetches the latest remote data
// and applies it if newer (or replays pending ops if this is the first load).
// Skips UI state updates if isCancelled returns true after an await.
export const refreshFromRemote = async (
  { fetchData, putData, getEntries, applyRemote, isCancelled },
  state,
) => {
  if (state.pendingWriteRef.current || isCancelled?.()) return;
  const setSyncStatus = (status) => {
    if (!isCancelled?.()) {
      state.setSyncStatus(status);
    }
  };
  const hasLoaded = state.hasLoadedRef ? state.hasLoadedRef.current : true;
  if (hasLoaded && state.dirtyRef.current) {
    setSyncStatus("syncing…");
    await pushEntries(putData, getEntries(), { ...state, setSyncStatus });
    return;
  }
  const seqAtStart = state.saveSeqRef?.current ?? 0;
  try {
    const remote = await fetchData();
    if (isCancelled?.() || state.pendingWriteRef.current) return;
    if (!hasLoaded) {
      if (state.hasLoadedRef?.current) return;
      await applyLoadedRemote(remote, { putData, applyRemote, isCancelled }, state);
      return;
    }
    if (
      state.dirtyRef.current ||
      (state.saveSeqRef?.current ?? 0) !== seqAtStart
    ) {
      return;
    }
    applyRefreshUpdate(remote, applyRemote, state);
    setSyncStatus("synced");
  } catch {
    setSyncStatus("offline");
  }
};
