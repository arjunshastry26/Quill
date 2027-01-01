import { PORTRAIT_PREFIX } from "@charviz/shared";
import type {
  AutoScanStats,
  ExtensionSnapshot,
  PipelineInput,
  PipelineState,
} from "@charviz/shared";
import { SCAN_OFF } from "../lib/pages";

const STATE_KEY = "charviz_state";
const SCAN_KEY = "charviz_scan";
const MAX_HISTORY = 6;

const EMPTY: ExtensionSnapshot = {
  current: null,
  history: [],
  pinnedReference: null,
  autoScan: {},
  focusCharacterId: null,
  codexRevision: 0,
};

/** The heavy part of a painted run. Written once, under its own key. */
interface Portrait {
  imageDataUrl: string;
  embedding: number[];
}

export type Change = "scan" | "all";

/** `imageDataUrl` holds the portrait's storage key here, never the image itself. */
let snapshot: ExtensionSnapshot = EMPTY;
/** Portraits painted or used since this worker started. */
const portraits = new Map<string, Portrait>();
/** Portrait keys that exist in session storage. */
let stored = new Set<string>();
/** Unfinished runs the reader asked for, running or waiting. Auto-Scan's are not among them. */
const asked = new Set<string>();
const listeners = new Set<(change: Change) => void>();

function portraitKeys({ current, history }: ExtensionSnapshot): Set<string> {
  return new Set(
    [current, ...history]
      .map((run) => run?.result?.imageDataUrl)
      .filter((key): key is string => key?.startsWith(PORTRAIT_PREFIX) === true),
  );
}

async function listSessionKeys(): Promise<string[]> {
  if (typeof chrome.storage.session.getKeys === "function") {
    return chrome.storage.session.getKeys();
  }
  return Object.keys(await chrome.storage.session.get(null));
}

/** What an unfinished run is once Chrome has stopped the service worker: it cannot be resumed. */
function interrupted(run: PipelineState): PipelineState {
  if (run.status !== "running") return run;
  return {
    ...run,
    status: "error",
    error: {
      message: "Chrome stopped the extension during this run. Try again.",
      code: "INTERRUPTED",
      retryable: true,
      step: "render",
    },
  };
}

/**
 * Restores state after Chrome restarts the service worker. Runs that were still active are
 * reported as interrupted. Also removes orphaned portrait keys that no run in the restored
 * snapshot references.
 */
export const stateReady: Promise<void> = Promise.all([
  chrome.storage.session.get([STATE_KEY, SCAN_KEY]),
  listSessionKeys().catch(() => null),
]).then(async ([saved, allKeys]) => {
  snapshot = {
    ...EMPTY,
    ...(saved[STATE_KEY] as Partial<ExtensionSnapshot> | undefined),
    autoScan: (saved[SCAN_KEY] as ExtensionSnapshot["autoScan"] | undefined) ?? {},
  };
  const used = portraitKeys(snapshot);
  if (allKeys) {
    const existing = allKeys.filter((key) => key.startsWith(PORTRAIT_PREFIX));
    const orphans = existing.filter((key) => !used.has(key));
    stored = new Set(existing.filter((key) => used.has(key)));
    if (orphans.length > 0) {
      await chrome.storage.session.remove(orphans).catch(console.error);
    }
  } else {
    stored = used;
  }
  snapshot.current = snapshot.current && interrupted(snapshot.current);
  snapshot.history = snapshot.history.map(interrupted);
  if (snapshot.pinnedReference) {
    const { id, name } = snapshot.pinnedReference;
    snapshot.pinnedReference = { id, name };
  }
});

export function getSnapshot(): ExtensionSnapshot {
  return snapshot;
}

export function subscribe(listener: (change: Change) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Moves a portrait out of the run, because the run is written and sent again on every change. */
function lighten(run: PipelineState | null, items: Record<string, unknown>): PipelineState | null {
  const { result } = run ?? {};
  if (!run || !result?.imageDataUrl?.startsWith("data:")) return run;
  const key = `${PORTRAIT_PREFIX}${run.runId}:${result.seed}`;
  if (!stored.has(key)) {
    const portrait: Portrait = { imageDataUrl: result.imageDataUrl, embedding: result.embedding };
    portraits.set(key, portrait);
    stored.add(key);
    items[key] = portrait;
  }
  return { ...run, result: { ...result, imageDataUrl: key, embedding: [] } };
}

/** The run with its portrait and embedding, for saving or repainting it. */
export async function withPortrait(run: PipelineState): Promise<PipelineState> {
  const key = run.result?.imageDataUrl;
  if (!run.result || !key?.startsWith(PORTRAIT_PREFIX)) return run;
  const portrait =
    portraits.get(key) ?? ((await chrome.storage.session.get(key))[key] as Portrait | undefined);
  if (!portrait) throw new Error("This result is no longer available. Highlight the passage again.");
  return { ...run, result: { ...run.result, ...portrait } };
}

let outbox: Promise<unknown> = Promise.resolve();

/** Resolves after all queued session storage writes finish. */
export function flushState(): Promise<void> {
  return outbox.then(() => undefined);
}

/** What `SCAN_OFF` is known to be. Undefined until it has been written. */
let scanOff: boolean | undefined;

/** Tells pages whether any tab is scanning, so that the others need not start the background. */
async function storeScanOff(autoScan: ExtensionSnapshot["autoScan"]): Promise<void> {
  const off = !Object.values(autoScan).some((stats) => stats.enabled);
  if (off === scanOff) return;
  scanOff = undefined;
  if (off) await chrome.storage.local.set({ [SCAN_OFF]: true });
  else await chrome.storage.local.remove(SCAN_OFF);
  scanOff = off;
}

/** Corrects `SCAN_OFF` after a restart, which ends all scanning without a word. */
export function checkScanOff(): void {
  outbox = outbox.then(() => storeScanOff(snapshot.autoScan)).catch(console.error);
}

/** What is stored is only read after a restart, and then nothing in the history is running any more. */
function toStore(): Omit<ExtensionSnapshot, "autoScan"> {
  const { autoScan: _, ...rest } = snapshot;
  return { ...rest, history: rest.history.map(interrupted) };
}

/** Over quota: drop oldest unsaved portraits from history until the write succeeds. */
async function retryWithoutOldest(items: Record<string, unknown>): Promise<boolean> {
  while (snapshot.history.length > 0) {
    const oldest = snapshot.history[snapshot.history.length - 1];
    snapshot = { ...snapshot, history: snapshot.history.slice(0, -1) };
    const stillUsed = portraitKeys(snapshot);
    const oldKey = oldest?.result?.imageDataUrl;
    const toRemove: string[] = [];
    if (oldKey?.startsWith(PORTRAIT_PREFIX) && !stillUsed.has(oldKey)) {
      stored.delete(oldKey);
      portraits.delete(oldKey);
      delete items[oldKey];
      toRemove.push(oldKey);
    }
    items[STATE_KEY] = toStore();
    if (toRemove.length > 0) {
      await chrome.storage.session.remove(toRemove).catch(() => undefined);
    }
    try {
      await chrome.storage.session.set(items);
      return true;
    } catch {
      // Still over quota; keep dropping the oldest unsaved portrait.
    }
  }
  return false;
}

export function patchState(patch: Partial<ExtensionSnapshot>): void {
  const items: Record<string, unknown> = {};
  snapshot = { ...snapshot, ...patch };
  const keys = Object.keys(patch);
  const scanOnly = keys.length > 0 && keys.every((key) => key === "autoScan");
  if (!scanOnly) {
    snapshot.current = lighten(snapshot.current, items);
    snapshot.history = snapshot.history.map((run) => lighten(run, items) as PipelineState);
    items[STATE_KEY] = toStore();
  }
  if (patch.autoScan !== undefined) items[SCAN_KEY] = patch.autoScan;

  const used = portraitKeys(snapshot);
  const gone = scanOnly ? [] : [...stored].filter((key) => !used.has(key));
  for (const key of gone) {
    stored.delete(key);
    portraits.delete(key);
  }
  outbox = outbox
    .then(async () => {
      const removeGone = async () => {
        if (gone.length > 0) await chrome.storage.session.remove(gone).catch(console.error);
      };
      // Before the listeners below tell the panel that scanning is on.
      if (patch.autoScan) await storeScanOff(patch.autoScan).catch(console.error);
      try {
        // The new state first: if Chrome stops us in between, a spare portrait is left, not a missing one.
        await chrome.storage.session.set(items).catch(async (error) => {
          if (gone.length === 0) throw error;
          await removeGone();
          await chrome.storage.session.set(items);
        });
        await removeGone();
        return scanOnly ? ("scan" as const) : ("all" as const);
      } catch (error) {
        if (!scanOnly && (await retryWithoutOldest(items))) {
          return "all" as const;
        }
        console.error(error);
        return scanOnly ? ("scan" as const) : ("all" as const);
      }
    })
    // After the write, so a panel that is told about a portrait can load it.
    .then((change) => {
      for (const listener of listeners) {
        try {
          listener(change);
        } catch (error) {
          console.error(error);
        }
      }
    })
    // One failure must not stop every later write.
    .catch(console.error);
}

function isUnsaved(state: PipelineState | null): state is PipelineState {
  return Boolean(state?.result?.imageDataUrl) && state?.result?.savedSeed !== state?.result?.seed;
}

/** Finds a run that is on screen or in the history. */
export function findRun(runId: string): PipelineState | undefined {
  const { current, history } = snapshot;
  return current?.runId === runId ? current : history.find((entry) => entry.runId === runId);
}

/**
 * Whether two passages with the same words are one place in the novel: at the same address, or with
 * the same text around them. Otherwise they can be about different people.
 */
export function samePlace(a: PipelineInput, b: PipelineInput): boolean {
  return a.url === b.url || (a.context !== "" && a.context === b.context);
}

/** Finds an unsaved portrait that was already painted for this passage. */
export function findUnsaved(input: PipelineInput, text: string): PipelineState | undefined {
  const { current, history } = snapshot;
  return [current, ...history]
    .filter(isUnsaved)
    .find(
      (run) =>
        run.input.novelKey === input.novelKey &&
        run.input.text === text &&
        samePlace(run.input, input),
    );
}

/** Finds an unfinished run the reader asked for. */
export function findAsked(matches: (run: PipelineState) => boolean): PipelineState | undefined {
  const { current, history } = snapshot;
  return [current, ...history]
    .filter((run) => run !== null)
    .find((run) => asked.has(run.runId) && matches(run));
}

/** Keeps the newest. A run without a new portrait never takes the place of one that has. */
function keepNewest(runs: PipelineState[]): PipelineState[] {
  let portraits = MAX_HISTORY;
  let others = MAX_HISTORY;
  return runs.filter((run) => (isUnsaved(run) ? portraits-- : others--) > 0);
}

/**
 * Shows a run in the panel. What it replaces moves to the history if it is an unsaved portrait, or
 * something the reader asked for that is not finished.
 */
export function showRun(state: PipelineState): void {
  const { current, history } = snapshot;
  if (current?.runId === state.runId) {
    patchState({ current: state });
    return;
  }
  const remaining = history.filter((entry) => entry.runId !== state.runId);
  const stays = current !== null && (asked.has(current.runId) || isUnsaved(current));
  patchState({ current: state, history: keepNewest(stays ? [current, ...remaining] : remaining) });
}

/** Shows at once what the reader asks for, even if it has to wait for its turn. */
export function startRun(state: PipelineState): void {
  asked.add(state.runId);
  const { text, context, url } = state.input;
  // Asking again settles an earlier failure on this passage.
  const settled = ({ input, status }: PipelineState) =>
    status !== "running" && input.text === text && input.context === context && input.url === url;
  const history = snapshot.history.filter((run) => !settled(run) || isUnsaved(run));
  snapshot = { ...snapshot, history };
  showRun(state);
}

/**
 * Updates something the reader asked for. The screen belongs to what was asked for last, so an
 * earlier run is updated in the history: its portrait waits there, and so does its failure. Only
 * an empty screen takes it.
 */
export function updateRun(
  update: PipelineState,
  /** The run it takes the place of, such as a request that turned out to be painted already. */
  replaced = update.runId,
): void {
  // The novel may have been renamed since the run started, and what is shown has the new name.
  const { novelKey } = findRun(update.runId)?.input ?? update.input;
  const state = { ...update, input: { ...update.input, novelKey } };
  asked.delete(replaced);
  if (state.status === "running") asked.add(state.runId);
  const { current, history } = snapshot;
  if (!current || current.runId === replaced) {
    showRun(state);
    return;
  }
  const old = history.find((entry) => entry.runId === replaced);
  const others = history.filter((entry) => entry === old || entry.runId !== state.runId);
  const here = current.runId === state.runId ? [] : [state];
  // An unsaved portrait makes room for a different run, but is not lost to it.
  if (old && old.runId !== state.runId && isUnsaved(old)) here.push(old);
  patchState({
    history: keepNewest(
      old ? others.flatMap((entry) => (entry === old ? here : [entry])) : [...here, ...others],
    ),
  });
}

/** Ends a run that broke off without a result, so that it does not look busy for ever. */
export function failRun(runId: string, error: unknown): void {
  const run = asked.has(runId) ? findRun(runId) : undefined;
  asked.delete(runId);
  if (!run) return;
  const message = error instanceof Error ? error.message : String(error);
  updateRun({
    ...run,
    status: "error",
    error: { message, code: "PIPELINE_FAILED", retryable: true, step: "render" },
  });
}

/** Turns portraits of a deleted character into new ones, so that they can be bookmarked again. */
export function detachRuns(characterId: string): void {
  const detach = <T extends PipelineState | null>(run: T): T => {
    const result = run?.result;
    if (!run || !result) return run;
    const saved = result.savedCharacterId === characterId;
    const matched = result.matchedCharacterId === characterId;
    if (!saved && !matched) return run;
    return {
      ...run,
      result: {
        ...result,
        ...(saved ? { savedCharacterId: null, savedSeed: null } : {}),
        ...(matched ? { mode: "new", matchedCharacterId: null, matchedName: null } : {}),
      },
    };
  };
  patchState({ current: detach(snapshot.current), history: snapshot.history.map(detach) });
}

/** Adds a finished portrait to the unsaved ones without replacing what is on screen. */
export function addUnsaved(state: PipelineState): void {
  const remaining = snapshot.history.filter((entry) => entry.runId !== state.runId);
  patchState({ history: keepNewest([state, ...remaining]) });
}

/** Removes a run from the unsaved ones, once it has been saved. */
export function dropUnsaved(runId: string): void {
  patchState({ history: snapshot.history.filter((entry) => entry.runId !== runId) });
}

/** Removes every unsaved portrait, except those that are being painted or waiting for it. */
export function clearUnsaved(): void {
  const { current, history } = snapshot;
  const keep = !isUnsaved(current) || current.status === "running";
  patchState({
    current: keep ? current : null,
    history: history.filter((run) => run.status === "running"),
  });
}

export function setAutoScan(tabId: number, stats: AutoScanStats | null): void {
  const autoScan = { ...snapshot.autoScan };
  if (stats) autoScan[tabId] = stats;
  else delete autoScan[tabId];
  patchState({ autoScan });
}
