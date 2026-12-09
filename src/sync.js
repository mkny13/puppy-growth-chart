// Remote sync helpers: Worker requests and the shared "push local edits" routine.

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

// Handles focus / visibility refresh: pushes unflushed local edits if dirty,
// otherwise fetches the latest remote data and applies it if newer.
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
  if (state.dirtyRef.current) {
    setSyncStatus("syncing…");
    await pushEntries(putData, getEntries(), { ...state, setSyncStatus });
    return;
  }
  try {
    const remote = await fetchData();
    if (isCancelled?.() || state.pendingWriteRef.current || state.dirtyRef.current) return;
    if (
      remote?.updated &&
      remote.updated !== state.lastSyncedRef.current &&
      Array.isArray(remote.entries)
    ) {
      applyRemote(remote.entries);
      state.lastSyncedRef.current = remote.updated;
    }
    setSyncStatus("synced");
  } catch {
    setSyncStatus("offline");
  }
};
