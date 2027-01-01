import { PANEL_PORT, PENDING_PREFIX } from "@charviz/shared";
import type {
  BackgroundToContentMessage,
  CharacterRecord,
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
  deleteCharacter,
  getCharacter,
  getCharacterSources,
  getCharactersStamp,
  getCharactersByNovel,
  trimSeen,
} from "../db/charvizDb";
import {
  forgetAll,
  forgetCharacter,
  forgetPassage,
  recallPainted,
  rememberPainted,
} from "../db/paintedDb";
import { createApiClient } from "../lib/apiClient";
import { getClientId } from "../lib/clientId";
import { normalizeText, resolveNovelKey } from "../lib/filter";
import { toEditJpeg, toStorageWebp } from "../lib/image";
import { checkPages, listedOn } from "../db/pages";
import { getSettings } from "../lib/settings";
import { createLaneRunner, dedupAutoSaveTarget } from "./lanes";
import { adoptOldNovels, inNovelNow, renameNovel } from "./novels";
import {
  candidateKey,
  initialState,
  mergeTraits,
  rankCandidates,
  regenerate,
  runPipeline,
  saveResult,
} from "./pipeline";
import type { PipelineDeps, RunOptions } from "./pipeline";
import {
  addUnsaved,
  checkScanOff,
  clearUnsaved,
  dropUnsaved,
  findRun,
  findUnsaved,
  flushState,
  getSnapshot,
  patchState,
  samePlace,
  setAutoScan,
  showRun,
  stateReady,
  subscribe,
  withPortrait,
} from "./state";
import type { Change } from "./state";

const MENU_ID = "charviz-visualize";
/** About 40 long chapters. */
const MAX_SEEN_PER_NOVEL = 5000;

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

const pageOf = (url: string) => url.split("#")[0];

/** Whether a portrait would still be matched against the same saved characters, unchanged. */
function sameCandidates(
  { input, result }: PipelineState,
  characters: CharacterRecord[],
  matchThreshold: number,
): boolean {
  if (result?.candidates === undefined) return false;
  const embedding = Float32Array.from(result.embedding);
  const ranked = rankCandidates(input.text, embedding, characters, matchThreshold);
  return candidateKey(ranked) === result.candidates;
}

/**
 * The portrait this highlight would lead to, if it is already painted: same page, surrounding text,
 * art style and saved characters to match. The same words elsewhere can describe someone else.
 */
async function recallForReader(
  input: PipelineInput,
  loading: Promise<PipelineDeps>,
): Promise<PipelineState | undefined> {
  const painted = await recallPainted(input.novelKey, input.text);
  if (!painted?.result) return undefined;
  const { artStyle, matchSimThreshold } = (await loading).settings;
  if (painted.result.artStyle !== artStyle) return undefined;
  if (pageOf(painted.input.url) !== pageOf(input.url)) return undefined;
  if (painted.input.context !== input.context) return undefined;
  const characters = await getCharactersByNovel(input.novelKey);
  return sameCandidates(painted, characters, matchSimThreshold)
    ? asAskedNow(painted, input)
    : undefined;
}

/** A portrait Auto-Scan may show again. Bookmarked passages keep their own mark instead. */
async function recallForScan(input: PipelineInput): Promise<PipelineState | undefined> {
  const painted = await recallPainted(input.novelKey, input.text);
  if (!painted?.result) return undefined;
  const { artStyle, matchedCharacterId } = painted.result;
  const settings = await getSettings();
  if (artStyle !== settings.artStyle) return undefined;
  if (!samePlace(painted.input, input)) return undefined;
  const characters = await getCharactersByNovel(input.novelKey);
  // It will be bookmarked without asking, so it must not add someone a second time.
  if (settings.autoSave && !sameCandidates(painted, characters, settings.matchSimThreshold)) {
    return undefined;
  }
  const bookmarked = characters.some(({ sourceQuote }) => sourceQuote === painted.input.text);
  const gone = matchedCharacterId && !characters.some(({ id }) => id === matchedCharacterId);
  return bookmarked || gone ? undefined : withNews(painted, () => asAskedNow(painted, input));
}

/**
 * The run with what the reader has since changed about the character it updates. Bookmarking an
 * older portrait must not bring an old name back or lose traits it knows nothing about.
 */
async function withNews<T extends PipelineState | undefined>(
  painted: PipelineState,
  /** Called after the lookup, because the run may be saved or cleared during it. */
  latest: () => T,
): Promise<PipelineState | T> {
  const id = painted.result?.matchedCharacterId;
  const character = id ? await getCharacter(id) : undefined;
  const run = latest();
  const result = run?.result;
  if (!character || !run || !result) return run;
  const { name } = character;
  const edited = result.name !== result.matchedName;
  return {
    ...run,
    result: {
      ...result,
      matchedName: name,
      name: edited ? result.name : name,
      traits: mergeTraits(character.traits, result.traits),
    },
  };
}

/** The tab and page may be different ones today. A newer version on screen wins. */
function asAskedNow(painted: PipelineState, input: PipelineInput): PipelineState {
  const live = findRun(painted.runId);
  const run = live?.status === "done" && live.result?.imageDataUrl ? live : painted;
  return { ...run, input: { ...input, text: painted.input.text } };
}

async function save(
  /** Read inside the lane, so a second click sees what the first one saved. */
  load: () => Promise<PipelineState>,
  edits: { name: string; traits: CharacterTraits },
  /** Auto-save only: cards made since this moment may be the same new person. */
  newSince?: number,
): Promise<PipelineState> {
  const saved = await lanes.enqueue("save", async () => {
    const state = await inNovelNow(await load());
    const target =
      newSince === undefined ? { state, edits } : await dedupAutoSaveTarget(state, edits, newSince);
    // First, so that Chrome stopping us in between cannot offer a bookmarked portrait as a new one.
    void forgetPassage(state.input.novelKey, state.input.text);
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

async function run(
  input: PipelineInput,
  options: RunOptions = {},
  /** Show the portrait this passage already has, instead of painting another. */
  reuse = false,
): Promise<PipelineState> {
  return lanes.enqueueFor(passageKey(input), async () => {
    const startedAt = Date.now();
    const loading = createDeps(showRun);
    let looking = reuse;
    const lookup = reuse
      ? recallForReader(input, loading)
          .catch(() => undefined)
          .finally(() => (looking = false))
      : undefined;
    const deps = await loading;
    // Opening a large library can take a moment, and the reader should see that work has started.
    if (looking) showRun(initialState({ ...input, text: normalizeText(input.text) }));
    const painted = await lookup;
    if (painted) showRun(painted);
    const state = painted ?? (await runPipeline(input, options, deps));
    if (options.referenceId && state.status === "done") patchState({ pinnedReference: null });
    if (deps.settings.autoSave && state.status === "done" && state.result) {
      const full = painted ? await withPortrait(state) : state;
      return save(async () => full, state.result, options.forceNew ? undefined : startedAt);
    }
    if (!painted) void rememberPainted(state);
    return state;
  });
}

function runManual(input: PipelineInput): Promise<PipelineState> {
  const referenceId = getSnapshot().pinnedReference?.id ?? null;
  return run(input, { referenceId }, referenceId === null);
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
    const painted = findUnsaved(input, normalizeText(input.text));
    if (painted?.status === "done") {
      const shown = await withNews(painted, () => findRun(painted.runId) ?? painted);
      if (!lanes.isReaderActive()) showRun(shown);
      return shown;
    }
    const recalled = await recallForScan(input).catch(() => undefined);
    if (recalled?.result && (await getSettings()).autoSave) {
      const full = await withPortrait(recalled);
      return save(async () => full, recalled.result, startedAt);
    }
    if (recalled) {
      if (!lanes.isReaderActive()) showRun(recalled);
      else if (!findRun(recalled.runId)) addUnsaved(recalled);
      return recalled;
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
    const { switchedOn } = getSnapshot().autoScan[input.tabId ?? -1] ?? {};
    const switchedOnAt = switchedOn?.novelKey === input.novelKey ? switchedOn.at : undefined;
    const result = await runPipeline(input, { switchedOnAt }, deps);
    if (deps.settings.autoSave && result.status === "done" && result.result) {
      return save(async () => result, result.result, startedAt);
    }
    void rememberPainted(result);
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
    ...(tab.incognito ? { incognito: true } : {}),
  };
}

async function marksOn(url: string): Promise<ParagraphMark[]> {
  const novelKey = resolveNovelKey(url, (await getSettings()).novelOverrides);
  const ids = await listedOn(url);
  // Sorted as in the database, because the last of two marks on one paragraph wins.
  const characters = ids
    ? (await Promise.all(ids.sort().map(getCharacter))).filter((found) => found !== undefined)
    : await getCharactersByNovel(novelKey);
  const page = url.split("#")[0];
  return characters
    .filter((found) => found.novelKey === novelKey && found.sourceUrl.split("#")[0] === page)
    .map(({ id, name, sourceQuote }) => ({ text: sourceQuote, characterId: id, name }));
}

/** Drops the counters of closed tabs. Listening for that would start the background on every close. */
async function dropClosedTabs(): Promise<void> {
  const counted = Object.keys(getSnapshot().autoScan).map(Number);
  if (counted.length === 0) return;
  const open = new Set((await chrome.tabs.query({})).map(({ id }) => id));
  for (const tabId of counted) if (!open.has(tabId)) setAutoScan(tabId, null);
}

async function contentReady(tab: chrome.tabs.Tab, tabId: number): Promise<ContentReadyReply> {
  const stats = getSnapshot().autoScan[tabId];
  if (stats) setAutoScan(tabId, { ...stats, queued: 0 });
  void dropClosedTabs().catch(console.error);
  return { autoScan: stats?.enabled ?? false, marks: await marksOn(tab.url ?? "") };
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
        await restoreRun(message.characterId.slice(PENDING_PREFIX.length));
      } else {
        patchState({ focusCharacterId: message.characterId });
      }
      return null;
  }
}

/* ---------- Messages from the side panel ---------- */

async function restoreRun(runId: string): Promise<void> {
  const entry = findRun(runId);
  const shown = entry && (await withNews(entry, () => findRun(runId)));
  if (shown) showRun(shown);
}

function requireRun(runId: string): PipelineState {
  const state = findRun(runId);
  if (!state) throw new Error("This result is no longer available. Highlight the passage again.");
  return state;
}

async function toggleAutoScan(tabId: number, enabled: boolean): Promise<void> {
  const message: BackgroundToContentMessage = { type: "SET_AUTOSCAN", enabled };
  if (enabled) {
    const { url = "" } = await chrome.tabs.get(tabId);
    const novelKey = resolveNovelKey(url, (await getSettings()).novelOverrides);
    await trimSeen(novelKey, MAX_SEEN_PER_NOVEL);
    setAutoScan(tabId, {
      enabled,
      scanned: 0,
      skipped: 0,
      queued: 0,
      readable: true,
      // Earlier verdicts on this novel now only count if they still hold.
      switchedOn: { novelKey, at: Date.now() },
    });
  } else {
    setAutoScan(tabId, null);
  }
  try {
    // A page that loads from now on must find that scanning is on.
    await flushState();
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
      // The sample is how readers check that the Worker answers, so it always paints.
      await run(message.input, { referenceId: getSnapshot().pinnedReference?.id ?? null });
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
        const state = await regenerate(
          await withPortrait(requireRun(message.runId)),
          message,
          await createDeps(showRun),
        );
        void rememberPainted(state);
        return state;
      });
      return null;
    case "SAVE_RESULT":
      await lanes.waitFor(message.runId);
      await save(() => withPortrait(requireRun(message.runId)), message);
      return null;
    case "RESTORE_RUN":
      await restoreRun(message.runId);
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
        void forgetCharacter(message.characterId);
        const { pinnedReference, codexRevision } = getSnapshot();
        patchState({
          codexRevision: codexRevision + 1,
          pinnedReference: pinnedReference?.id === message.characterId ? null : pinnedReference,
        });
      });
      return null;
    case "RENAME_NOVEL":
      await lanes.enqueue("save", () => renameNovel(message.url, message.name));
      return null;
    case "CLEAR_UNSAVED":
      // After a bookmark that was pressed first, which still needs its portrait.
      await lanes.enqueue("save", async () => {
        clearUnsaved();
        await forgetAll();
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

chrome.runtime.onInstalled.addListener(({ reason }) => {
  // The version before may have been an older one, which saves characters without listing them.
  if (reason === "update") {
    checkList(true);
    void stateReady.then(() => lanes.enqueue("save", adoptOldNovels)).catch(console.error);
  }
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

// Starts the background once per browser start, for the checks below.
chrome.runtime.onStartup.addListener(() => undefined);

void stateReady.then(checkScanOff);

function checkList(updated = false): void {
  checkPages(getCharactersStamp, getCharacterSources, updated)
    .then(async (wrong) => {
      if (!wrong) return;
      // Pages that were already open may have been told that they have no marks.
      for (const { id, url } of await chrome.tabs.query({})) {
        if (id === undefined || !url) continue;
        for (const mark of await marksOn(url)) {
          sendToTab(id, { type: "MARK_PARAGRAPH", mark }).catch(() => undefined);
        }
      }
    })
    .catch(console.error);
}
checkList();
