import { PANEL_PORT, PENDING_PREFIX } from "@charviz/shared";
import type {
  BackgroundToContentMessage,
  CharacterTraits,
  ContentMessage,
  ContentReadyReply,
  MessageReply,
  PanelMessage,
  ParagraphMark,
  PassagePayload,
  PipelineInput,
  PipelineState,
  PortMessage,
  RunMode,
  ScanReply,
} from "@charviz/shared";
import {
  clearSeen,
  deleteCharacter,
  getCharacter,
  getCharactersByNovel,
} from "../db/charvizDb";
import { createApiClient } from "../lib/apiClient";
import { getClientId } from "../lib/clientId";
import { normalizeText, resolveNovelKey } from "../lib/filter";
import { toEditJpeg, toStorageWebp } from "../lib/image";
import { getSettings } from "../lib/settings";
import { createLaneRunner, dedupAutoSaveTarget } from "./lanes";
import { regenerate, runPipeline, saveResult } from "./pipeline";
import type { PipelineDeps, RunOptions } from "./pipeline";
import {
  addUnsaved,
  dropUnsaved,
  findRun,
  findUnsaved,
  getSnapshot,
  patchState,
  setAutoScan,
  showRun,
  stateReady,
  subscribe,
  withPortrait,
} from "./state";
import type { Change } from "./state";

const MENU_ID = "charviz-visualize";

/* ---------- Running work ---------- */

const lanes = createLaneRunner();
const passageKey = (input: PipelineInput) => `${input.novelKey}\n${normalizeText(input.text)}`;

async function createDeps(publish: (state: PipelineState) => void): Promise<PipelineDeps> {
  const settings = await getSettings();
  return {
    settings,
    api: createApiClient({ ...settings, clientId: await getClientId() }),
    images: { toStorageWebp, toEditJpeg },
    publish,
  };
}

function sendToTab(tabId: number, message: BackgroundToContentMessage): Promise<unknown> {
  return chrome.tabs.sendMessage(tabId, message);
}

function markParagraph(state: PipelineState, characterId: string, name: string): void {
  if (state.input.tabId === undefined) return;
  const mark: ParagraphMark = { text: state.input.text, characterId, name };
  // The tab may have been closed or navigated since the run started.
  sendToTab(state.input.tabId, { type: "MARK_PARAGRAPH", mark }).catch(() => undefined);
}

async function save(
  /** Read inside the lane, so a second click sees what the first one saved. */
  load: () => Promise<PipelineState>,
  edits: { name: string; traits: CharacterTraits },
  /** Auto-save only: cards made since this moment may be the same new person. */
  newSince?: number,
): Promise<PipelineState> {
  const saved = await lanes.enqueue("save", async () => {
    const state = await load();
    const target =
      newSince === undefined ? { state, edits } : await dedupAutoSaveTarget(state, edits, newSince);
    const done = await saveResult(target.state, target.edits);
    if (lanes.isReaderActive() && getSnapshot().current?.runId !== done.runId) {
      dropUnsaved(done.runId);
    } else {
      showRun(done);
    }
    return done;
  });
  patchState({ codexRevision: getSnapshot().codexRevision + 1 });
  if (saved.result?.savedCharacterId) {
    markParagraph(saved, saved.result.savedCharacterId, saved.result.name);
  }
  return saved;
}

async function run(input: PipelineInput, options: RunOptions = {}): Promise<PipelineState> {
  return lanes.enqueueFor(passageKey(input), async () => {
    const startedAt = Date.now();
    const deps = await createDeps(showRun);
    const state = await runPipeline(input, options, deps);
    if (options.referenceId && state.status === "done") patchState({ pinnedReference: null });
    if (deps.settings.autoSave && state.status === "done" && state.result) {
      return save(async () => state, state.result, options.forceNew ? undefined : startedAt);
    }
    return state;
  });
}

function runManual(input: PipelineInput): Promise<PipelineState> {
  return run(input, { referenceId: getSnapshot().pinnedReference?.id ?? null });
}

/** Failures that would repeat for every following paragraph. */
function isFatal(state: PipelineState): boolean {
  return (
    state.status === "error" &&
    state.error?.retryable === false &&
    state.error.code !== "CONTENT_FLAGGED" &&
    state.error.code !== "INVALID_REQUEST"
  );
}

async function scanParagraph(input: PipelineInput): Promise<ScanReply> {
  const state = await lanes.enqueue("scan", async () => {
    // The reader is already having this passage painted, so do not pay for it twice.
    await lanes.waitFor(passageKey(input));
    const startedAt = Date.now();
    // Show a portrait that is still waiting to be bookmarked instead of painting it again.
    const painted = findUnsaved(input.novelKey, normalizeText(input.text));
    if (painted?.status === "done") {
      if (!lanes.isReaderActive()) showRun(painted);
      return painted;
    }
    // Most paragraphs lead nowhere. Only a portrait or a failure may replace what is on screen.
    const deps = await createDeps((next) => {
      if (lanes.isReaderActive()) {
        // The portrait waits with the other unsaved ones instead of pushing the reader's away.
        if (next.status === "done" && !deps.settings.autoSave) addUnsaved(next);
      } else if (next.result || next.status === "error") {
        showRun(next);
      }
    });
    const result = await runPipeline(input, {}, deps);
    if (deps.settings.autoSave && result.status === "done" && result.result) {
      return save(async () => result, result.result, startedAt);
    }
    return result;
  });

  if (isFatal(state)) {
    if (input.tabId !== undefined) {
      const stats = getSnapshot().autoScan[input.tabId];
      if (stats) setAutoScan(input.tabId, { ...stats, enabled: false, queued: 0 });
    }
    return { skipped: true, mark: null, stop: true };
  }

  let mark: ParagraphMark | null = null;
  if (state.status === "done" && state.result) {
    mark = {
      text: input.text,
      characterId: state.result.savedCharacterId ?? PENDING_PREFIX + state.runId,
      name: state.result.name,
    };
  } else if (state.skip?.characterId) {
    const character = await getCharacter(state.skip.characterId);
    if (character) mark = { text: input.text, characterId: character.id, name: character.name };
  }
  return { skipped: state.status !== "done", mark, stop: false };
}

/* ---------- Messages from web pages ---------- */

async function toInput(
  passage: PassagePayload,
  tab: chrome.tabs.Tab,
  mode: RunMode,
): Promise<PipelineInput> {
  const url = tab.url ?? "";
  const { novelOverrides } = await getSettings();
  return {
    text: passage.text,
    context: passage.context,
    chapter: passage.chapter,
    url,
    novelKey: resolveNovelKey(url, novelOverrides),
    mode,
    tabId: tab.id,
  };
}

async function contentReady(tab: chrome.tabs.Tab, tabId: number): Promise<ContentReadyReply> {
  const stats = getSnapshot().autoScan[tabId];
  if (stats) setAutoScan(tabId, { ...stats, queued: 0 });
  const url = tab.url ?? "";
  const { novelOverrides } = await getSettings();
  const characters = await getCharactersByNovel(resolveNovelKey(url, novelOverrides));
  const page = url.split("#")[0];
  return {
    autoScan: stats?.enabled ?? false,
    marks: characters
      .filter((character) => character.sourceUrl.split("#")[0] === page)
      .map(({ id, name, sourceQuote }) => ({ text: sourceQuote, characterId: id, name })),
  };
}

async function handleContentMessage(
  message: ContentMessage,
  tab: chrome.tabs.Tab,
  tabId: number,
): Promise<unknown> {
  await stateReady;
  switch (message.type) {
    case "CONTENT_READY":
      return contentReady(tab, tabId);
    case "VISUALIZE_SELECTION":
      await runManual(await toInput(message.passage, tab, "manual"));
      return null;
    case "AUTOSCAN_PARAGRAPH":
      return scanParagraph(await toInput(message.passage, tab, "auto"));
    case "SCAN_STATS": {
      const stats = getSnapshot().autoScan[tabId];
      if (stats) {
        const { scanned, skipped, queued, readable } = message;
        setAutoScan(tabId, { ...stats, scanned, skipped, queued, readable });
      }
      return null;
    }
    case "OPEN_CHARACTER":
      if (message.characterId.startsWith(PENDING_PREFIX)) {
        restoreRun(message.characterId.slice(PENDING_PREFIX.length));
      } else {
        patchState({ focusCharacterId: message.characterId });
      }
      return null;
  }
}

/* ---------- Messages from the side panel ---------- */

function restoreRun(runId: string): void {
  const entry = findRun(runId);
  if (entry) showRun(entry);
}

function requireRun(runId: string): PipelineState {
  const state = findRun(runId);
  if (!state) throw new Error("This result is no longer available. Highlight the passage again.");
  return state;
}

async function toggleAutoScan(tabId: number, enabled: boolean): Promise<void> {
  const message: BackgroundToContentMessage = { type: "SET_AUTOSCAN", enabled };
  if (enabled) {
    // Switching on means "look at this page", so earlier verdicts on this novel are dropped.
    const { url = "" } = await chrome.tabs.get(tabId);
    await clearSeen(resolveNovelKey(url, (await getSettings()).novelOverrides));
  }
  setAutoScan(
    tabId,
    enabled ? { enabled, scanned: 0, skipped: 0, queued: 0, readable: true } : null,
  );
  try {
    await sendToTab(tabId, message);
  } catch {
    if (!enabled) return;
    // Tabs that were open before the extension was installed have no content script yet.
    try {
      await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] });
      await sendToTab(tabId, message);
    } catch {
      setAutoScan(tabId, null);
      throw new Error("CharViz cannot run on this page.");
    }
  }
}

async function handlePanelMessage(message: PanelMessage): Promise<unknown> {
  await stateReady;
  switch (message.type) {
    case "RUN_TEXT":
      await runManual(message.input);
      return null;
    case "VISUALIZE_ANYWAY": {
      const { input, skip } = requireRun(message.runId);
      // The extractor already declined this passage once, so asking again needs a firm request.
      await run(input, { bypassChecks: true, forceNew: skip?.kind === "extract" });
      return null;
    }
    case "FORCE_NEW":
      await run(requireRun(message.runId).input, { bypassChecks: true, forceNew: true });
      return null;
    case "REGENERATE":
      await lanes.enqueueFor(message.runId, async () => {
        // A bookmark that was pressed first must be part of what is repainted.
        await lanes.enqueue("save", async () => undefined);
        return regenerate(
          await withPortrait(requireRun(message.runId)),
          message,
          await createDeps(showRun),
        );
      });
      return null;
    case "SAVE_RESULT":
      await lanes.waitFor(message.runId);
      await save(() => withPortrait(requireRun(message.runId)), message);
      return null;
    case "RESTORE_RUN":
      restoreRun(message.runId);
      return null;
    case "TOGGLE_AUTOSCAN":
      await toggleAutoScan(message.tabId, message.enabled);
      return null;
    case "SET_REFERENCE": {
      const character = message.characterId ? await getCharacter(message.characterId) : undefined;
      patchState({
        pinnedReference: character ? { id: character.id, name: character.name } : null,
      });
      return null;
    }
    case "CONSUME_FOCUS":
      patchState({ focusCharacterId: null });
      return null;
    case "DELETE_CHARACTER":
      await lanes.enqueue("save", async () => {
        await deleteCharacter(message.characterId);
        const { pinnedReference, codexRevision } = getSnapshot();
        patchState({
          codexRevision: codexRevision + 1,
          pinnedReference: pinnedReference?.id === message.characterId ? null : pinnedReference,
        });
      });
      return null;
  }
}

/* ---------- Listeners (registered synchronously, as MV3 requires) ---------- */

/** Must run before any `await`, while Chrome still honours the user's click. */
function openPanel(tab: chrome.tabs.Tab): void {
  if (tab.id === undefined) return;
  chrome.sidePanel.open({ tabId: tab.id }).catch(console.error);
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(console.error);
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_ID,
      title: "Visualize Character with CharViz",
      contexts: ["selection"],
    });
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== MENU_ID || !tab) return;
  openPanel(tab);
  void (async () => {
    await stateReady;
    const fallback: PassagePayload = { text: info.selectionText ?? "", context: "", chapter: "" };
    const passage =
      tab.id === undefined
        ? fallback
        : await sendToTab(tab.id, { type: "GET_SELECTION" })
            .then((reply) => (reply as PassagePayload | null) ?? fallback)
            .catch(() => fallback);
    await runManual(await toInput(passage, tab, "manual"));
  })().catch(console.error);
});

chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return false;
  const fromPanel = sender.url?.startsWith(chrome.runtime.getURL("")) ?? false;
  const tab = sender.tab;
  let work: Promise<unknown>;
  if (fromPanel) {
    work = handlePanelMessage(message as PanelMessage);
  } else if (tab?.id !== undefined) {
    const contentMessage = message as ContentMessage;
    if (contentMessage.type === "VISUALIZE_SELECTION" || contentMessage.type === "OPEN_CHARACTER") {
      openPanel(tab);
    }
    work = handleContentMessage(contentMessage, tab, tab.id);
  } else {
    return false;
  }
  work.then(
    (value) => sendResponse({ ok: true, value } satisfies MessageReply<unknown>),
    (error: unknown) =>
      sendResponse({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      } satisfies MessageReply<unknown>),
  );
  return true;
});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== PANEL_PORT) return;
  const send = (change: Change) => {
    const snapshot = getSnapshot();
    port.postMessage(
      (change === "scan"
        ? { type: "SCAN", autoScan: snapshot.autoScan }
        : { type: "SNAPSHOT", snapshot }) satisfies PortMessage,
    );
  };
  let unsubscribe: () => void = () => undefined;
  let connected = true;
  port.onDisconnect.addListener(() => {
    connected = false;
    unsubscribe();
  });
  void stateReady.then(() => {
    if (!connected) return;
    unsubscribe = subscribe(send);
    send("all");
  });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void stateReady.then(() => {
    if (getSnapshot().autoScan[tabId]) setAutoScan(tabId, null);
  });
});
