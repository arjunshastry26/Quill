import type { AutoScanStats, ExtensionSnapshot, PipelineState } from "@charviz/shared";

const STATE_KEY = "charviz_state";
const MAX_HISTORY = 6;

const EMPTY: ExtensionSnapshot = {
  current: null,
  history: [],
  pinnedReference: null,
  autoScan: {},
  focusCharacterId: null,
  codexRevision: 0,
};

let snapshot: ExtensionSnapshot = EMPTY;
const listeners = new Set<(snapshot: ExtensionSnapshot) => void>();

/**
 * Restores state after Chrome restarts the service worker. A run that was still active
 * cannot be resumed, so it is reported as interrupted.
 */
export const stateReady: Promise<void> = chrome.storage.session.get(STATE_KEY).then((stored) => {
  const saved = stored[STATE_KEY] as ExtensionSnapshot | undefined;
  if (!saved) return;
  snapshot = { ...EMPTY, ...saved };
  const { current } = snapshot;
  if (current?.status === "running") {
    snapshot.current = {
      ...current,
      status: "error",
      error: {
        message: "Chrome stopped the extension during this run. Try again.",
        code: "INTERRUPTED",
        retryable: true,
        step: "render",
      },
    };
  }
});

export function getSnapshot(): ExtensionSnapshot {
  return snapshot;
}

export function subscribe(listener: (snapshot: ExtensionSnapshot) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function patchState(patch: Partial<ExtensionSnapshot>): void {
  snapshot = { ...snapshot, ...patch };
  const latest = snapshot;
  chrome.storage.session.set({ [STATE_KEY]: latest }).catch(() => {
    // Over quota: the older unsaved portraits are the only expendable part.
    snapshot = { ...snapshot, history: [] };
    return chrome.storage.session.set({ [STATE_KEY]: snapshot }).catch(console.error);
  });
  for (const listener of listeners) listener(latest);
}

function isUnsaved(state: PipelineState | null): state is PipelineState {
  return Boolean(state?.result?.imageDataUrl) && state?.result?.savedSeed !== state?.result?.seed;
}

/** Finds a run that is on screen or in the history. */
export function findRun(runId: string): PipelineState | undefined {
  const { current, history } = snapshot;
  return current?.runId === runId ? current : history.find((entry) => entry.runId === runId);
}

/** Finds an unsaved portrait that was already painted for this passage. */
export function findUnsaved(novelKey: string, text: string): PipelineState | undefined {
  const { current, history } = snapshot;
  return [current, ...history]
    .filter(isUnsaved)
    .find(({ input }) => input.novelKey === novelKey && input.text === text);
}

/** Shows a run in the panel. An unsaved portrait that it replaces moves to the history. */
export function showRun(state: PipelineState): void {
  const { current, history } = snapshot;
  if (current?.runId === state.runId) {
    patchState({ current: state });
    return;
  }
  const remaining = history.filter((entry) => entry.runId !== state.runId);
  patchState({
    current: state,
    history: (isUnsaved(current) ? [current, ...remaining] : remaining).slice(0, MAX_HISTORY),
  });
}

/** Adds a finished portrait to the unsaved ones without replacing what is on screen. */
export function addUnsaved(state: PipelineState): void {
  const remaining = snapshot.history.filter((entry) => entry.runId !== state.runId);
  patchState({ history: [state, ...remaining].slice(0, MAX_HISTORY) });
}

/** Removes a run from the unsaved ones, once it has been saved. */
export function dropUnsaved(runId: string): void {
  patchState({ history: snapshot.history.filter((entry) => entry.runId !== runId) });
}

export function setAutoScan(tabId: number, stats: AutoScanStats | null): void {
  const autoScan = { ...snapshot.autoScan };
  if (stats) autoScan[tabId] = stats;
  else delete autoScan[tabId];
  patchState({ autoScan });
}
