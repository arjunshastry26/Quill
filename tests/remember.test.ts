import { IDBFactory } from "fake-indexeddb";
import "fake-indexeddb/auto";
import * as shared from "@charviz/shared";
import { RECIPE_VERSION, SAMPLE_PASSAGE } from "@charviz/shared";
import type {
  CharacterExtraction,
  ContentMessage,
  MessageReply,
  PanelMessage,
  PipelineState,
  ScanReply,
} from "@charviz/shared";
import { openDB } from "idb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/* The real background runs here. Only Chrome, the image encoder and the network are stand-ins. */

const PAID = ["gate", "embed", "extract", "render"] as const;
type Route = (typeof PAID)[number];
type Listener = (message: unknown, sender: object, reply: (value: unknown) => void) => boolean;

const PAGE = "https://novel.test/tale/chapter-1";
const ETHAN = "Ethan stepped into the light, silver hair loose over the collar of a dark leather jacket.";
const CLARA = "Clara stood by the window, copper hair braided over the shoulder of a blue silk robe.";
const HE = "He had long silver hair and a worn black leather coat.";
const PLAIN = "The old house settled around them while rain tapped softly against the narrow windows.";

let local: Record<string, unknown>;
let session: Record<string, unknown>;
let calls: Record<Route, number>;
let offline: boolean;
let listener: Listener;
let installed: (details: { reason: string }) => void;
let state: typeof import("../apps/extension/src/background/state");
let painted: typeof import("../apps/extension/src/db/paintedDb");
let characters: typeof import("../apps/extension/src/db/charvizDb");
const tabs: Record<number, { id: number; url: string; incognito?: boolean }> = {};

function area(data: () => Record<string, unknown>) {
  return {
    get: async (keys: string | string[] | null) => {
      const all = data();
      const wanted = keys === null ? Object.keys(all) : [keys].flat();
      return structuredClone(Object.fromEntries(wanted.filter((k) => k in all).map((k) => [k, all[k]])));
    },
    set: async (items: Record<string, unknown>) => void Object.assign(data(), structuredClone(items)),
    remove: async (keys: string | string[]) => {
      for (const key of [keys].flat()) delete data()[key];
    },
    getKeys: async () => Object.keys(data()),
  };
}

/** A different unit vector for each text. */
function embeddingOf(text: string): number[] {
  const vector = new Array<number>(768).fill(0);
  let hash = 7;
  for (const char of text) hash = (hash * 31 + char.charCodeAt(0)) % 768;
  vector[hash] = 1;
  return vector;
}

async function fakeFetch(url: string | URL | Request, init?: RequestInit): Promise<Response> {
  const route = new URL(String(url)).pathname.slice(1) as Route;
  calls[route] += 1;
  if (offline) throw new TypeError("Failed to fetch");
  if (route === "render") {
    return Response.json({
      imageBase64: btoa(`portrait ${calls.render} ${Math.random()}`),
      mimeType: "image/jpeg",
      isEdit: false,
      estimatedNeurons: 1,
    });
  }
  const body = JSON.parse(String(init?.body));
  if (route === "gate") {
    const yes = / hair /.test(body.text);
    return Response.json({
      answers: {
        has_visuals: { type: "noul", noul: yes ? 0.96 : 0.1 },
        action: {
          type: "choice",
          choice: yes ? "new_character" : "ignore",
          probabilities: yes ? { new_character: 0.9 } : { ignore: 0.9 },
        },
        richness: { type: "score", score: yes ? 3.4 : 0.4 },
      },
      usage: { input_tokens: 1, output_tokens: 0 },
    });
  }
  if (route === "embed") {
    return Response.json({
      embedding: embeddingOf(body.text),
      usage: { prompt_tokens: 1, total_tokens: 1 },
    });
  }
  // "He" is whoever the surrounding text is about.
  const about = String(body.passage).startsWith("He ") ? body.context : body.passage;
  const name = String(about).split(" ")[0] as string;
  const match = body.forceNew
    ? undefined
    : body.matchedProfiles.find((profile: { name: string }) => profile.name === name);
  const unknown = "unspecified";
  const data: CharacterExtraction = {
    mode: match ? "update" : "new",
    matched_character_id: match?.id ?? null,
    character_name: name,
    traits: { hair: "silver", eyes: unknown, outfit: "coat", build: unknown, accessories: unknown, extra: unknown },
    setting_hint: "attic",
    image_prompt: "A portrait",
  };
  return Response.json({
    data,
    usage: { prompt_tokens: 1, completion_tokens: 1, cached_tokens: 0 },
  });
}

/** Starts the service worker again. Databases and local storage stay, as in Chrome. */
async function startWorker(): Promise<void> {
  vi.resetModules();
  vi.doMock("../apps/extension/src/lib/image", async (original) => ({
    ...(await original<typeof import("../apps/extension/src/lib/image")>()),
    toStorageWebp: async (blob: Blob) => new Blob([blob], { type: "image/webp" }),
    toEditJpeg: async (blob: Blob) => blob,
  }));
  vi.stubGlobal("navigator", { locks: { request: async (_: string, job: () => unknown) => job() } });
  const event = { addListener: () => undefined };
  vi.stubGlobal("chrome", {
    storage: { local: area(() => local), session: area(() => session) },
    runtime: {
      id: "quill",
      getURL: (path: string) => `chrome-extension://quill/${path}`,
      getPlatformInfo: async () => ({}),
      onInstalled: { addListener: (added: typeof installed) => void (installed = added) },
      onStartup: event,
      onConnect: event,
      onMessage: { addListener: (added: Listener) => void (listener = added) },
    },
    contextMenus: { onClicked: event, removeAll: () => undefined },
    sidePanel: { open: async () => undefined, setPanelBehavior: async () => undefined },
    tabs: {
      query: async () => Object.values(tabs),
      get: async (id: number) => tabs[id],
      sendMessage: async () => null,
    },
  });
  await import("../apps/extension/src/background/index");
  state = await import("../apps/extension/src/background/state");
  painted = await import("../apps/extension/src/db/paintedDb");
  characters = await import("../apps/extension/src/db/charvizDb");
  await state.stateReady;
}

/** Chrome was closed and opened again, so session storage is empty. */
async function restartBrowser(): Promise<void> {
  await settled();
  session = {};
  await startWorker();
}

async function post<T>(message: ContentMessage | PanelMessage, sender: object): Promise<T> {
  const reply = await new Promise<MessageReply<T>>((resolve) => {
    listener(message, { id: "quill", ...sender }, (value) => resolve(value as MessageReply<T>));
  });
  if (!reply.ok) throw new Error(reply.error);
  return reply.value;
}

const panel = (message: PanelMessage) =>
  post<null>(message, { url: "chrome-extension://quill/sidepanel.html" });
const passage = (text: string) => ({ text, context: "", chapter: "Chapter 1" });
const highlight = (text: string, tabId = 1, context = "") =>
  post<null>(
    { type: "VISUALIZE_SELECTION", passage: { ...passage(text), context } },
    { tab: tabs[tabId] },
  );
const scan = (text: string, tabId = 1, context = "") =>
  post<ScanReply>(
    { type: "AUTOSCAN_PARAGRAPH", passage: { ...passage(text), context } },
    { tab: tabs[tabId] },
  );
const switchOn = (tabId = 1) => panel({ type: "TOGGLE_AUTOSCAN", tabId, enabled: true });

const current = () => state.getSnapshot().current as PipelineState;
const portrait = async () => (await state.withPortrait(current())).result?.imageDataUrl;
/** Waits for writes nobody waits for in the extension. */
async function settled(): Promise<void> {
  await state.flushState();
  await painted.recallPainted("nothing", "nothing");
}
async function paidFor(work: () => Promise<unknown>): Promise<number[]> {
  const before = { ...calls };
  await work();
  return PAID.map((route) => calls[route] - before[route]);
}
const bookmark = () => {
  const { runId, result } = current();
  return panel({ type: "SAVE_RESULT", runId, name: result!.name, traits: result!.traits });
};
const setSettings = (patch: object) => {
  local.charviz_settings = { ...(local.charviz_settings as object), ...patch };
};

const NOTHING = [0, 0, 0, 0];
const HIGHLIGHT = [0, 1, 1, 1];
const SCAN = [1, 1, 1, 1];

beforeEach(async () => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("fetch", fakeFetch);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  local = { charviz_settings: { proxyUrl: "https://worker.test" } };
  session = {};
  calls = { gate: 0, embed: 0, extract: 0, render: 0 };
  offline = false;
  tabs[1] = { id: 1, url: PAGE };
  tabs[2] = { id: 2, url: PAGE };
  await startWorker();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("highlighting a passage again", () => {
  it("shows the portrait it has, also after a browser restart and without a connection", async () => {
    expect(await paidFor(() => highlight(ETHAN))).toEqual(HIGHLIGHT);
    const first = await portrait();
    await highlight(CLARA);
    expect(await paidFor(() => highlight(ETHAN))).toEqual(NOTHING);
    expect(await portrait()).toBe(first);

    await restartBrowser();
    offline = true;
    tabs[7] = { id: 7, url: `${PAGE}#p4` };
    expect(await paidFor(() => highlight(`  ${ETHAN}\n`, 7))).toEqual(NOTHING);
    expect(await portrait()).toBe(first);
    expect(current().input).toMatchObject({ tabId: 7, text: ETHAN, mode: "manual" });
  });

  it("paints again when the same words are about someone else on that page", async () => {
    await highlight(HE, 1, "Ethan walked in.");
    expect(current().result?.name).toBe("Ethan");
    expect(await paidFor(() => highlight(HE, 1, "Marcus walked in."))).toEqual(HIGHLIGHT);
    expect(current().result?.name).toBe("Marcus");
    expect(await paidFor(() => highlight(HE, 1, "Marcus walked in."))).toEqual(NOTHING);
  });

  it("always asks the Worker for the sample, which readers use to test the connection", async () => {
    const sample = {
      type: "RUN_TEXT",
      input: {
        text: SAMPLE_PASSAGE,
        context: "",
        chapter: "Sample",
        url: "",
        novelKey: "charviz-sample",
        mode: "manual",
      },
    } as const;
    await panel(sample);
    expect(current().status).toBe("done");
    await restartBrowser();
    offline = true;
    await panel(sample);
    expect(current().status).toBe("error");
  });

  it("pays once when the same passage is asked for twice in a row, or from two tabs", async () => {
    expect(
      await paidFor(() => Promise.all([highlight(ETHAN), highlight(ETHAN), highlight(ETHAN, 2)])),
    ).toEqual(HIGHLIGHT);
  });

  it("always paints for Regenerate and Force New Character, then shows the newest", async () => {
    await highlight(ETHAN);
    const first = await portrait();
    const { runId, result } = current();
    const { name, traits, imagePrompt } = result!;
    const again = { type: "REGENERATE", runId, name, traits, imagePrompt, useReference: false } as const;
    expect(await paidFor(() => panel(again))).toEqual([0, 0, 0, 1]);
    const second = await portrait();
    expect(second).not.toBe(first);
    await restartBrowser();
    expect(await paidFor(() => highlight(ETHAN))).toEqual(NOTHING);
    expect(await portrait()).toBe(second);

    expect(await paidFor(() => panel({ type: "FORCE_NEW", runId }))).toEqual(HIGHLIGHT);
    const third = await portrait();
    await highlight(CLARA);
    expect(await paidFor(() => highlight(ETHAN))).toEqual(NOTHING);
    expect(await portrait()).toBe(third);
  });

  it("always paints for Visualize Anyway", async () => {
    await highlight(ETHAN);
    expect(await paidFor(() => panel({ type: "VISUALIZE_ANYWAY", runId: current().runId }))).toEqual(
      HIGHLIGHT,
    );
  });

  it("paints when the art style, the page or the saved characters changed", async () => {
    await highlight(ETHAN);
    setSettings({ artStyle: "comic_ink" });
    expect(await paidFor(() => highlight(ETHAN))).toEqual(HIGHLIGHT);
    tabs[1]!.url = "https://novel.test/tale/chapter-2";
    expect(await paidFor(() => highlight(ETHAN))).toEqual(HIGHLIGHT);

    // Advice from the README: bookmark the first portrait, then highlight the change again.
    const change = "Ethan came back with his hair cut short, in a patched green tunic.";
    await highlight(change);
    expect(current().result?.mode).toBe("new");
    await highlight(ETHAN);
    await bookmark();
    expect(await paidFor(() => highlight(change))).toEqual(HIGHLIGHT);
    expect(current().result?.mode).toBe("update");
    expect(await paidFor(() => highlight(change))).toEqual(NOTHING);
  });

  it("paints with a pinned reference, and not from such a portrait afterwards", async () => {
    await highlight(CLARA);
    await bookmark();
    await highlight(ETHAN);
    const [clara] = await characters.getAllCharacters();
    await panel({ type: "SET_REFERENCE", characterId: clara!.id });
    expect(await paidFor(() => highlight(ETHAN))).toEqual(HIGHLIGHT);
    expect(current().result?.matchedName).toBe("Clara");
    expect(await paidFor(() => highlight(ETHAN))).toEqual(HIGHLIGHT);
    expect(current().result?.mode).toBe("new");
  });

  it("paints again when it was remembered by another version", async () => {
    await highlight(ETHAN);
    await settled();
    const db = await openDB("charviz_painted");
    const [record] = await db.getAll("runs");
    await db.put("runs", { ...record, version: RECIPE_VERSION - 1 });
    db.close();
    expect(await paidFor(() => highlight(ETHAN))).toEqual(HIGHLIGHT);
  });

  it("bookmarks a remembered portrait like a fresh one", async () => {
    await highlight(ETHAN);
    await restartBrowser();
    await highlight(ETHAN);
    await bookmark();
    const saved = await characters.getAllCharacters();
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ name: "Ethan", sourceQuote: ETHAN, sourceUrl: PAGE });
    expect(saved[0]!.imageBlob.size).toBeGreaterThan(0);
    await settled();
    expect(await painted.recallPainted("novel.test/tale", ETHAN)).toBeUndefined();
  });

  it("bookmarks a remembered portrait by itself when that setting was turned on", async () => {
    await highlight(ETHAN);
    setSettings({ autoSave: true });
    expect(await paidFor(() => highlight(ETHAN))).toEqual(NOTHING);
    expect(await characters.getAllCharacters()).toHaveLength(1);
  });
});

describe("switching Auto-Scan on again", () => {
  const readChapter = async () => {
    const replies = [];
    for (const text of [ETHAN, PLAIN, CLARA]) replies.push(await scan(text));
    return replies;
  };

  it("pays nothing for a chapter it has read, and still shows the portraits", async () => {
    await switchOn();
    expect(await paidFor(readChapter)).toEqual([3, 2, 2, 2]);
    await restartBrowser();
    offline = true;
    await switchOn();
    let replies: ScanReply[] = [];
    expect(await paidFor(async () => (replies = await readChapter()))).toEqual(NOTHING);
    expect(replies.map(({ mark }) => mark?.name)).toEqual(["Ethan", undefined, "Clara"]);
    expect(current().result?.name).toBe("Clara");
    expect(state.getSnapshot().history.map(({ result }) => result?.name)).toEqual(["Ethan"]);
    await panel({ type: "RESTORE_RUN", runId: state.getSnapshot().history[0]!.runId });
    expect(current().result?.name).toBe("Ethan");
  });

  it("paints again only what is gone", async () => {
    await switchOn();
    await readChapter();
    await painted.forgetPassage("novel.test/tale", ETHAN);
    await restartBrowser();
    // Without switching on, an earlier verdict counts, as before.
    expect(await paidFor(() => scan(ETHAN))).toEqual(NOTHING);
    await switchOn();
    expect(await paidFor(() => scan(ETHAN))).toEqual(SCAN);
    expect(await paidFor(() => scan(CLARA))).toEqual(NOTHING);
  });

  it("paints when another chapter has the same words", async () => {
    await switchOn();
    expect((await scan(HE, 1, "Ethan walked in.")).mark?.name).toBe("Ethan");
    await restartBrowser();
    tabs[1]!.url = "https://novel.test/tale/chapter-9";
    await switchOn();
    expect((await scan(HE, 1, "Marcus walked in.")).mark?.name).toBe("Marcus");
  });

  it.each([
    ["/tale/chapter-1", "/tale/chapter-2"],
    ["/#/tale/chapter-1", "/#/tale/chapter-2"],
    ["/tale#chapter-1", "/tale#chapter-2"],
  ])("tells the same words in %s and %s apart, with and without a restart", async (one, two) => {
    for (const between of [async () => undefined, restartBrowser]) {
      vi.stubGlobal("indexedDB", new IDBFactory());
      await restartBrowser();
      tabs[1]!.url = `https://reader.test${one}`;
      await switchOn();
      expect((await scan(HE, 1, "Ethan walked in.")).mark?.name).toBe("Ethan");
      await between();
      tabs[1]!.url = `https://reader.test${two}`;
      // Nobody switches it on again within the same millisecond.
      await new Promise((resolve) => setTimeout(resolve, 5));
      await switchOn();
      expect((await scan(HE, 1, "Marcus walked in.")).mark?.name).toBe("Marcus");
      // Both are known now, as long as the browser stays open.
      if (between === restartBrowser) continue;
      expect(await paidFor(() => scan(HE, 1, "Marcus walked in."))).toEqual(NOTHING);
      tabs[1]!.url = `https://reader.test${one}`;
      expect((await scan(HE, 1, "Ethan walked in.")).mark?.name).toBe("Ethan");
    }
  });

  it("is free at another address when the text around the passage is the same", async () => {
    await switchOn();
    await scan(ETHAN, 1, "Rain fell.");
    for (const url of [`${PAGE}#p4`, `${PAGE}?from=mail`]) {
      for (const between of [async () => undefined, restartBrowser]) {
        await between();
        tabs[1]!.url = url;
        await switchOn();
        expect(await paidFor(() => scan(ETHAN, 1, "Rain fell."))).toEqual(NOTHING);
      }
    }
  });

  it("bookmarks what it finds once that setting is on, without adding anyone twice", async () => {
    const change = "Ethan came back with his hair cut short, in a patched green tunic.";
    await switchOn();
    await scan(ETHAN);
    await scan(change);
    await restartBrowser();
    setSettings({ autoSave: true });
    await switchOn();
    expect(await paidFor(() => scan(ETHAN))).toEqual(NOTHING);
    expect(await characters.getAllCharacters()).toHaveLength(1);
    // Ethan is known now, so the other portrait would be a second Ethan.
    expect(await paidFor(() => scan(change))).toEqual(SCAN);
    expect(await characters.getAllCharacters()).toHaveLength(1);
  });

  it("paints in the new art style", async () => {
    await switchOn();
    await scan(ETHAN);
    await restartBrowser();
    setSettings({ artStyle: "comic_ink" });
    await switchOn();
    expect(await paidFor(() => scan(ETHAN))).toEqual(SCAN);
    expect(current().result?.artStyle).toBe("comic_ink");
  });

  it("looks again at verdicts from another version, and at paragraphs that failed", async () => {
    await switchOn();
    offline = true;
    await scan(ETHAN);
    offline = false;
    expect(await paidFor(() => scan(ETHAN))).toEqual(SCAN);
    await characters.putSeen({
      key: characters.seenKey("novel.test/tale", await sha(PLAIN)),
      novelKey: "novel.test/tale",
      outcome: "skipped_gate",
      createdAt: 1,
    });
    await switchOn();
    expect(await paidFor(() => scan(PLAIN))).toEqual([1, 0, 0, 0]);
  });

  it("keeps the mark of a bookmarked passage, and paints once its character is deleted", async () => {
    await switchOn();
    await scan(ETHAN);
    await bookmark();
    const [ethan] = await characters.getAllCharacters();
    await restartBrowser();
    await switchOn();
    let reply!: ScanReply;
    expect(await paidFor(async () => (reply = await scan(ETHAN)))).toEqual(NOTHING);
    expect(reply.mark?.characterId).toBe(ethan!.id);

    await panel({ type: "DELETE_CHARACTER", characterId: ethan!.id });
    await switchOn();
    expect(await paidFor(() => scan(ETHAN))).toEqual(SCAN);
  });

  it("does not show an update of a character who was deleted", async () => {
    await highlight(ETHAN);
    await bookmark();
    const [ethan] = await characters.getAllCharacters();
    const change = "Ethan came back with his hair cut short, in a patched green tunic.";
    await scan(change);
    expect(current().result?.matchedCharacterId).toBe(ethan!.id);
    await panel({ type: "DELETE_CHARACTER", characterId: ethan!.id });
    await restartBrowser();
    await switchOn();
    expect(await paidFor(() => scan(change))).toEqual(SCAN);
    expect(current().result?.mode).toBe("new");
  });

  describe.each(["scanned again", "scanned after a restart", "opened from its mark"])(
    "an older portrait that is %s",
    (way) => {
      it("keeps the character's new name and traits when it is bookmarked", async () => {
        await highlight(ETHAN);
        await bookmark();
        const change = "Ethan came back with his hair cut short, in a patched green tunic.";
        const { mark } = await scan(change);
        const painted = current().result!;
        await highlight("Ethan had silver hair and wore a long red coat with brass buttons.");
        const { runId, result } = current();
        const traits = { ...result!.traits, eyes: "blue", outfit: "red coat" };
        await panel({ type: "SAVE_RESULT", runId, name: "Ethan Vale", traits });

        if (way === "scanned after a restart") await restartBrowser();
        if (way === "opened from its mark") {
          const open = { type: "OPEN_CHARACTER", characterId: mark!.characterId } as const;
          await post(open, { tab: tabs[1] });
        } else {
          await switchOn();
          expect(await paidFor(() => scan(change))).toEqual(NOTHING);
        }
        expect(current().result).toMatchObject({ name: "Ethan Vale", matchedName: "Ethan Vale" });
        await bookmark();
        const saved = await characters.getAllCharacters();
        expect(saved).toHaveLength(1);
        // The picture shows its own outfit, and nothing about the eyes.
        expect(painted.traits.eyes).toBe("unspecified");
        const { outfit } = painted.traits;
        expect(saved[0]).toMatchObject({ name: "Ethan Vale", traits: { eyes: "blue", outfit } });
      });
    },
  );

  it("does not replace the portrait the reader is waiting for", async () => {
    await scan(ETHAN);
    await restartBrowser();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      await held;
      return fakeFetch(url, init);
    });
    const reading = highlight(CLARA);
    await vi.waitFor(() => expect(current()?.input.text).toBe(CLARA));
    const reply = await scan(ETHAN);
    expect(reply.mark?.name).toBe("Ethan");
    expect(current().input.text).toBe(CLARA);
    expect(state.getSnapshot().history).toHaveLength(1);
    release();
    await reading;
    expect(current().result?.name).toBe("Clara");
  });

  it("starts a novel over once it holds too many verdicts", async () => {
    const novelKey = "novel.test/tale";
    for (const hash of ["a", "b", "c"]) {
      await characters.putSeen({ key: `${novelKey}:${hash}`, novelKey, outcome: "skipped_gate", createdAt: 1 });
    }
    await characters.trimSeen(novelKey, 3);
    expect(await characters.getSeen(`${novelKey}:a`)).toBeDefined();
    await characters.trimSeen(novelKey, 2);
    expect(await characters.getSeen(`${novelKey}:a`)).toBeUndefined();
  });
});

describe("the store of remembered portraits", () => {
  it("has a new version whenever what portraits are made with changes", async () => {
    const { prismNoulMin, prismChoiceMin, prismRichnessMin, matchSimThreshold } =
      shared.DEFAULT_SETTINGS;
    const recipe = JSON.stringify([
      [shared.PRISM_MODEL, shared.EMBEDDING_MODEL, shared.CHAT_MODEL, shared.RENDER_MODEL],
      [prismNoulMin, prismChoiceMin, prismRichnessMin, matchSimThreshold],
      [shared.PRISM_QUESTIONS, shared.EXTRACTION_SYSTEM_PROMPT, shared.EXTRACTION_JSON_SCHEMA],
      [shared.ART_STYLES, shared.EMBED_PREFIXES],
    ]);
    // Changed? Raise RECIPE_VERSION, then put the new values here.
    expect([RECIPE_VERSION, (await sha(recipe)).slice(0, 12)]).toEqual([1, "a1f3a9c3ade6"]);
  });

  it("keeps the last 30 and drops the oldest", async () => {
    await highlight(ETHAN);
    const run = { ...current(), result: (await state.withPortrait(current())).result };
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => (now += 1));
    for (let i = 0; i < painted.MAX_PAINTED; i += 1) {
      await painted.rememberPainted({ ...run, input: { ...run.input, text: `Passage ${i}` } });
    }
    const { novelKey } = run.input;
    expect(await painted.recallPainted(novelKey, ETHAN)).toBeUndefined();
    expect(await painted.recallPainted(novelKey, "Passage 0")).toBeDefined();
    expect(await painted.recallPainted(novelKey, "Passage 29")).toBeDefined();
  });

  it("is emptied on request, with the unsaved portraits in the panel, but not the bookmarks", async () => {
    await highlight(CLARA);
    await bookmark();
    await highlight(ETHAN);
    await highlight("Marcus waited there, black hair tied back over a long grey travelling coat.");
    expect(state.getSnapshot().history).toHaveLength(1);
    await panel({ type: "CLEAR_UNSAVED" });
    expect(state.getSnapshot()).toMatchObject({ current: null, history: [] });
    await state.flushState();
    expect(Object.keys(session).filter((key) => key.startsWith(shared.PORTRAIT_PREFIX))).toEqual([]);
    expect(await painted.recallPainted("novel.test/tale", ETHAN)).toBeUndefined();
    expect(await characters.getAllCharacters()).toHaveLength(1);
    expect(await paidFor(() => highlight(ETHAN))).toEqual(HIGHLIGHT);
  });

  it("keeps a bookmark that was pressed just before, and a portrait that is being painted", async () => {
    await highlight(ETHAN);
    const saving = bookmark();
    await new Promise((resolve) => setTimeout(resolve));
    await panel({ type: "CLEAR_UNSAVED" });
    await saving;
    expect(await characters.getAllCharacters()).toHaveLength(1);

    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      await held;
      return fakeFetch(url, init);
    });
    const reading = highlight(CLARA);
    await vi.waitFor(() => expect(current()?.input.text).toBe(CLARA));
    await panel({ type: "CLEAR_UNSAVED" });
    release();
    await reading;
    expect(current().status).toBe("done");
    expect(await paidFor(() => highlight(CLARA))).toEqual(NOTHING);
  });

  it("does not keep what was read in a private window", async () => {
    tabs[1]!.incognito = true;
    await highlight(ETHAN);
    await settled();
    expect(await painted.recallPainted("novel.test/tale", ETHAN)).toBeUndefined();
  });

  const silent = (): IDBOpenDBRequest =>
    Object.assign(Object.create(IDBOpenDBRequest.prototype), { addEventListener: () => undefined });
  /** Breaks only the store of remembered portraits. */
  const breakStore = (open: () => IDBOpenDBRequest) => {
    const real = indexedDB;
    vi.stubGlobal("indexedDB", {
      open: (name: string, version?: number) =>
        name === "charviz_painted" ? open() : real.open(name, version),
    });
  };

  it.each([
    ["cannot be opened", () => { throw new DOMException("corrupt", "UnknownError"); }],
    ["never answers", silent],
  ])("paints as usual when it %s", async (_, open) => {
    breakStore(open);
    await startWorker();
    expect(await paidFor(() => highlight(ETHAN))).toEqual(HIGHLIGHT);
    expect(await paidFor(() => highlight(ETHAN))).toEqual(HIGHLIGHT);
    await bookmark();
    await switchOn();
    expect(await paidFor(() => scan(CLARA))).toEqual(SCAN);
    await restartBrowser();
    await switchOn();
    expect(await paidFor(() => scan(CLARA))).toEqual(SCAN);
  });

  it("says so when it cannot be emptied", async () => {
    breakStore(silent);
    await startWorker();
    await expect(panel({ type: "CLEAR_UNSAVED" })).rejects.toThrow("could not be cleared");
  });

  it("shows that work has started before it answers", async () => {
    breakStore(silent);
    await startWorker();
    const reading = highlight(ETHAN);
    await vi.waitFor(() => expect(current()?.status).toBe("running"), { timeout: 500 });
    expect(calls.embed).toBe(0);
    expect(await paidFor(() => reading)).toEqual(HIGHLIGHT);
    expect(state.getSnapshot().history).toEqual([]);
  });

  it("does not bring back an older portrait when the newer one did not fit", async () => {
    await highlight(ETHAN);
    await settled();
    const put = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (this: IDBObjectStore) {
      throw new DOMException("full", "QuotaExceededError");
    });
    const run = { ...current(), result: (await state.withPortrait(current())).result };
    await painted.rememberPainted(run);
    put.mockRestore();
    expect(await painted.recallPainted("novel.test/tale", ETHAN)).toBeUndefined();
  });
});

describe("the name of a novel", () => {
  const OTHER = "https://other.test/story/chapter-1";
  const rename = (name: string, url = PAGE) => panel({ type: "RENAME_NOVEL", url, name });
  const inNovel = async (novel: string) =>
    (await characters.getCharactersByNovel(novel)).map(({ name }) => name).sort();
  const save = async (text: string, tabId = 1) => {
    await highlight(text, tabId);
    await bookmark();
  };
  const update = async () => {
    installed({ reason: "update" });
    await panel({ type: "CLEAR_UNSAVED" });
    await settled();
  };

  it("takes the characters along, and back again", async () => {
    await save(ETHAN);
    await rename("My Novel");
    expect(await inNovel("My Novel")).toEqual(["Ethan"]);
    expect(await inNovel("novel.test/tale")).toEqual([]);
    await highlight("Ethan came back with his hair cut short, in a patched green tunic.");
    expect(current().result?.mode).toBe("update");
    await rename("");
    expect(await inNovel("novel.test/tale")).toEqual(["Ethan"]);
  });

  it("joins a novel that already has the name, and can be undone", async () => {
    tabs[2]!.url = OTHER;
    await save(ETHAN);
    await save(CLARA, 2);
    await rename("other.test/story");
    expect(await inNovel("other.test/story")).toEqual(["Clara", "Ethan"]);
    await rename("My Novel");
    expect(await inNovel("other.test/story")).toEqual(["Clara"]);
    expect(await inNovel("My Novel")).toEqual(["Ethan"]);
  });

  it("does not pay again for what was painted or checked before", async () => {
    await save(CLARA);
    await switchOn();
    await scan(PLAIN);
    await highlight(ETHAN);
    await rename("My Novel");
    expect(await paidFor(() => highlight(ETHAN))).toEqual(NOTHING);
    expect(await paidFor(() => scan(PLAIN))).toEqual(NOTHING);
    await restartBrowser();
    expect(await paidFor(() => highlight(ETHAN))).toEqual(NOTHING);
  });

  it("bookmarks a portrait from before the rename under the new name", async () => {
    await highlight(ETHAN);
    await rename("My Novel");
    await bookmark();
    expect(await inNovel("My Novel")).toEqual(["Ethan"]);
  });

  it("also counts for a portrait that was still being painted", async () => {
    setSettings({ autoSave: true });
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url.includes("/render")) await held;
      return fakeFetch(url, init);
    });
    const painting = highlight(ETHAN);
    await vi.waitFor(() => expect(current()?.steps.render).toBe("running"));
    await rename("My Novel");
    release();
    await painting;
    expect(await inNovel("My Novel")).toEqual(["Ethan"]);
    expect(await inNovel("novel.test/tale")).toEqual([]);
  });

  it("finds characters that an earlier version kept under each chapter", async () => {
    await save(ETHAN);
    await save(CLARA);
    await save("Marcus had grey hair and a red cloak over his broad and crooked shoulders.");
    const byName = new Map((await characters.getAllCharacters()).map((entry) => [entry.name, entry]));
    const store = (name: string, novelKey: string, sourceUrl: string) =>
      characters.putCharacter({ ...byName.get(name)!, novelKey, sourceUrl });
    await store("Ethan", "site.test/saga-chapter-4", "https://site.test/saga-chapter-4");
    await store("Clara", "My Blog", "https://blog.test/2024/05/novel-a-chapter-4");
    // Left behind by a rename.
    await store("Marcus", "novel.test/tale", PAGE);
    setSettings({ novelOverrides: { "blog.test/2024/05": "My Blog", "novel.test/tale": "Tale" } });

    for (let i = 0; i < 2; i += 1) {
      await update();
      expect(await inNovel("site.test/saga")).toEqual(["Ethan"]);
      expect(await inNovel("My Blog")).toEqual(["Clara"]);
      expect(await inNovel("Tale")).toEqual(["Marcus"]);
    }
    expect(local.charviz_settings).toMatchObject({
      novelOverrides: { "blog.test/novel-a": "My Blog" },
    });
  });
});

async function sha(text: string): Promise<string> {
  const { sha256Hex } = await import("../apps/extension/src/lib/filter");
  return sha256Hex(text);
}
