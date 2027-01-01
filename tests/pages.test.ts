import { IDBFactory } from "fake-indexeddb";
import "fake-indexeddb/auto";
import type { CharacterRecord, ContentReadyReply, MessageReply, PortMessage } from "@charviz/shared";
import { PANEL_PORT } from "@charviz/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PAGES_READY, SCAN_OFF, backgroundNeeded, pageKey } from "../apps/extension/src/lib/pages";

/* The real background runs here. Only Chrome is a stand-in. */

type Data = Record<string, unknown>;
type Listener = (message: unknown, sender: object, reply: (value: unknown) => void) => boolean;
type Db = typeof import("../apps/extension/src/db/charvizDb");

const SITE = "https://novel.test/tale";
const PAGES = [`${SITE}/chapter-1`, `${SITE}/chapter-2`, `${SITE}/chapter-2?page=2`, `${SITE}/`, "https://other.test/a/b"];

let local: Data;
let session: Data;
/** Runs before every write to local storage. May throw, or never finish. */
let beforeWrite: (keys: string[]) => void | Promise<void>;
let tabs: { id: number; url: string }[];
let told: { tabId: number; message: unknown }[];
let listener: Listener;
let connect: (port: object) => void;
let installed: (details: { reason: string }) => void;
let db: Db;
let state: typeof import("../apps/extension/src/background/state");

function area(data: () => Data, hook: (keys: string[]) => void | Promise<void>) {
  return {
    get: async (keys: string | string[] | null) => {
      const all = data();
      const wanted = keys === null ? Object.keys(all) : [keys].flat();
      const found = wanted.filter((k) => k in all).map((k) => [k, all[k]]);
      const copy = structuredClone(Object.fromEntries(found));
      // Late, as in Chrome, so that two writers can get in each other's way.
      await new Promise((resolve) => setImmediate(resolve));
      return copy;
    },
    set: async (items: Data) => {
      await hook(Object.keys(items));
      Object.assign(data(), structuredClone(items));
    },
    remove: async (keys: string | string[]) => {
      if ([keys].flat().length > 0) await hook([]);
      for (const key of [keys].flat()) delete data()[key];
    },
  };
}

async function startWorker(): Promise<void> {
  vi.resetModules();
  const event = { addListener: () => undefined };
  vi.stubGlobal("navigator", { locks: { request: async (_: string, job: () => unknown) => job() } });
  vi.stubGlobal("chrome", {
    storage: {
      local: area(() => local, (keys) => beforeWrite(keys)),
      session: area(() => session, () => undefined),
    },
    runtime: {
      id: "quill",
      getURL: (path: string) => `chrome-extension://quill/${path}`,
      getPlatformInfo: async () => ({}),
      onInstalled: { addListener: (added: typeof installed) => void (installed = added) },
      onStartup: event,
      onConnect: { addListener: (added: typeof connect) => void (connect = added) },
      onMessage: { addListener: (added: Listener) => void (listener = added) },
    },
    contextMenus: { onClicked: event, removeAll: () => undefined },
    sidePanel: { setPanelBehavior: async () => undefined },
    tabs: {
      get: async (id: number) => tabs.find((tab) => tab.id === id),
      query: async () => tabs,
      sendMessage: async (tabId: number, message: unknown) => void told.push({ tabId, message }),
    },
  });
  await import("../apps/extension/src/background/index");
  db = await import("../apps/extension/src/db/charvizDb");
  state = await import("../apps/extension/src/background/state");
}

async function settled(): Promise<void> {
  for (let i = 0; i < 300; i++) await new Promise((resolve) => setImmediate(resolve));
}

async function start(): Promise<void> {
  await startWorker();
  await settled();
}

async function post<T>(message: object, sender: object): Promise<T> {
  const reply = await new Promise<MessageReply<T>>((resolve) => {
    listener(message, { id: "quill", ...sender }, (value) => resolve(value as MessageReply<T>));
  });
  if (!reply.ok) throw new Error(reply.error);
  return reply.value;
}
const panel = (message: object) => post(message, { url: "chrome-extension://quill/sidepanel.html" });
const ready = (url: string, id = 1) =>
  post<ContentReadyReply>({ type: "CONTENT_READY" }, { tab: { id, url } });
const toggle = (tabId: number, enabled: boolean) => panel({ type: "TOGGLE_AUTOSCAN", tabId, enabled });

const character = (id: string, sourceUrl: string, updatedAt = Date.now()) =>
  ({
    id,
    name: id,
    novelKey: new URL(sourceUrl).hostname === "novel.test" ? "novel.test/tale" : "other.test/a/b",
    sourceUrl,
    sourceQuote: `Words of ${id}.`,
    updatedAt,
  }) as CharacterRecord;

/** What the version before this list showed on a page, and what the page shows now. */
async function marks(url: string): Promise<{ before: string[]; now: string[] }> {
  const { deriveNovelKey } = await import("../apps/extension/src/lib/filter");
  const before = (await db.getCharactersByNovel(deriveNovelKey(url)))
    .filter(({ sourceUrl }) => sourceUrl.split("#")[0] === url.split("#")[0])
    .map(({ id }) => id);
  const now = (await backgroundNeeded(url)) ? (await ready(url)).marks.map((m) => m.characterId) : [];
  return { before, now };
}
async function expectSameMarks(): Promise<void> {
  for (const url of [...PAGES, `${PAGES[0]}#part`]) {
    const { before, now } = await marks(url);
    expect(now, url).toEqual(before);
  }
}

/** Saves and deletes the way a version without the list does. */
async function olderVersion(work: (store: IDBObjectStore) => void): Promise<void> {
  const open = indexedDB.open("charviz_db", 1);
  await new Promise((resolve) => (open.onsuccess = resolve));
  const tx = open.result.transaction("characters", "readwrite");
  work(tx.objectStore("characters"));
  await new Promise((resolve) => (tx.oncomplete = resolve));
  open.result.close();
}

beforeEach(async () => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  local = {};
  session = {};
  tabs = [];
  told = [];
  beforeWrite = () => undefined;
  await start();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("the list of pages with characters", () => {
  it("lets pages without characters load without the background, and no others", async () => {
    await db.putCharacter(character("a", `${PAGES[0]}#here`));
    expect(await Promise.all(PAGES.map(backgroundNeeded))).toEqual([true, false, false, false, false]);
    expect(await backgroundNeeded(`${PAGES[0]}#elsewhere`)).toBe(true);
  });

  it("finds a page whose address has a login in it, which the page itself cannot see", async () => {
    const url = "https://name:pass@novel.test/tale/chapter-5?mail=a@b";
    await db.putCharacter(character("a", url));
    expect(await backgroundNeeded("https://novel.test/tale/chapter-5?mail=a@b")).toBe(true);
    expect(await marks(url)).toEqual({ before: ["a"], now: ["a"] });
    expect(JSON.stringify(local)).not.toContain("pass");
  });

  it("reads only the characters of the page", async () => {
    for (let i = 0; i < 30; i++) await db.putCharacter(character(`c${i}`, `${SITE}/chapter-${i}`));
    const all = vi.spyOn(IDBIndex.prototype, "getAll");
    const one = vi.spyOn(IDBObjectStore.prototype, "get");
    expect((await ready(`${SITE}/chapter-7`)).marks.map((m) => m.characterId)).toEqual(["c7"]);
    expect(all).toHaveBeenCalledTimes(0);
    expect(one).toHaveBeenCalledTimes(1);
  });

  it("shows the same marks as before through 200 random changes and restarts", async () => {
    let seed = 7;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    for (let i = 0; i < 200; i++) {
      const id = `c${random(12)}`;
      const url = PAGES[random(PAGES.length)] as string;
      const kind = random(10);
      if (kind < 6) await db.putCharacter(character(id, url, i));
      else if (kind < 9) await db.deleteCharacter(id);
      else await start();
      if (i % 10 === 0) await expectSameMarks();
    }
    await expectSameMarks();
    const listed = Object.keys(local).filter((key) => key.startsWith("charviz_page:"));
    const used = new Set((await db.getAllCharacters()).map(({ sourceUrl }) => pageKey(sourceUrl)));
    expect(new Set(listed)).toEqual(used);
  });

  it("keeps the order of marks, because the last one on a paragraph wins", async () => {
    for (const id of ["b", "c", "a"]) await db.putCharacter(character(id, PAGES[0] as string));
    expect((await marks(PAGES[0] as string)).now).toEqual(["a", "b", "c"]);
  });

  it("loses no entry when many characters are saved, moved and deleted at once", async () => {
    await db.putCharacter(character("gone", PAGES[0] as string));
    await Promise.all([
      ...Array.from({ length: 20 }, (_, i) => db.putCharacter(character(`c${i}`, PAGES[i % 2] as string))),
      db.deleteCharacter("gone"),
      ...Array.from({ length: 5 }, (_, i) => db.putCharacter(character(`c${i}`, PAGES[2] as string))),
    ]);
    await expectSameMarks();
  });

  it("never misses a page, wherever Chrome stops the background", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    for (let stopAt = 1; stopAt <= 8; stopAt++) {
      const url = `${SITE}/chapter-9${stopAt}`;
      let writes = 0;
      beforeWrite = () => (++writes >= stopAt ? new Promise<void>(() => undefined) : undefined);
      void db.putCharacter(character("a", url, stopAt));
      void db.putCharacter(character("b", url, stopAt));
      void db.deleteCharacter("a");
      await settled();
      // While it is stopped, and after it starts again.
      const saved = (await db.getAllCharacters()).map(({ sourceUrl }) => sourceUrl);
      for (const page of saved) expect(await backgroundNeeded(page)).toBe(true);
      beforeWrite = () => undefined;
      await start();
      await expectSameMarks();
      expect((await marks(url)).now).toEqual((await marks(url)).before);
    }
  });

  it("still saves when storage is full, and has every page ask", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    beforeWrite = (keys) => {
      if (keys.length > 0) throw new Error("QUOTA_BYTES quota exceeded");
    };
    await db.putCharacter(character("a", PAGES[0] as string));
    await expectSameMarks();
    expect(await backgroundNeeded(PAGES[1] as string)).toBe(true);

    // Making the list again is tried once per browser session, not on every page.
    const reads = vi.spyOn(IDBObjectStore.prototype, "getAll");
    await start();
    expect(reads).toHaveBeenCalled();
    reads.mockClear();
    await start();
    expect(reads).not.toHaveBeenCalled();
    await expectSameMarks();

    beforeWrite = () => undefined;
    session = {};
    await start();
    await expectSameMarks();
    expect(await backgroundNeeded(PAGES[1] as string)).toBe(false);
  });

  it("is made for characters that are already there, and nobody waits for it", async () => {
    await olderVersion((store) => {
      for (let i = 0; i < 250; i++) store.put(character(`c${i}`, `${SITE}/chapter-${i}`, i));
    });
    local = {};
    let release: () => void = () => undefined;
    beforeWrite = (keys) =>
      keys.includes(PAGES_READY) ? new Promise<void>((resolve) => (release = resolve)) : undefined;
    await start();
    expect(await marks(`${SITE}/chapter-249`)).toEqual({ before: ["c249"], now: ["c249"] });
    release();
    await settled();
    expect(local[PAGES_READY]).toBe("250:249");
    expect(await backgroundNeeded(`${SITE}/chapter-249`)).toBe(true);
    expect(await backgroundNeeded(`${SITE}/chapter-250`)).toBe(false);
  });

  it.each([
    ["saved", (store: IDBObjectStore) => store.put(character("b", PAGES[1] as string, 9))],
    ["moved", (store: IDBObjectStore) => store.put(character("a", PAGES[1] as string, 9))],
  ])("notices a character that an older version %s, and marks the open page", async (_, change) => {
    await db.putCharacter(character("a", PAGES[0] as string, 5));
    await olderVersion(change);
    expect(await backgroundNeeded(PAGES[1] as string)).toBe(false);
    tabs = [
      { id: 3, url: PAGES[1] as string },
      { id: 4, url: PAGES[3] as string },
    ];
    await start();
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ tabId: 3, message: { type: "MARK_PARAGRAPH" } });
    await expectSameMarks();
  });

  it("notices a character that an older version deleted", async () => {
    await db.putCharacter(character("a", PAGES[0] as string, 5));
    await db.putCharacter(character("b", PAGES[1] as string, 6));
    await olderVersion((store) => store.delete("a"));
    await start();
    expect(await backgroundNeeded(PAGES[0] as string)).toBe(false);
    await expectSameMarks();
  });

  it("is made again after an update, even if the stamp of an older version's changes fits", async () => {
    await db.putCharacter(character("a", PAGES[0] as string, 5));
    await db.putCharacter(character("b", PAGES[1] as string, 6));
    // With the clock turned back: still two characters, and the newest is still from 6.
    await olderVersion((store) => {
      store.delete("a");
      store.put(character("c", PAGES[3] as string, 4));
    });
    tabs = [{ id: 3, url: PAGES[3] as string }];
    await startWorker();
    installed({ reason: "update" });
    await settled();
    expect(told).toMatchObject([{ tabId: 3, message: { type: "MARK_PARAGRAPH" } }]);
    await expectSameMarks();
    expect(await backgroundNeeded(PAGES[0] as string)).toBe(false);
  });

  it("is made only once for an update", async () => {
    await olderVersion((store) => store.put(character("a", PAGES[0] as string, 5)));
    local = {};
    const reads = vi.spyOn(IDBObjectStore.prototype, "getAll");
    await startWorker();
    installed({ reason: "update" });
    await settled();
    // One part with the character, and an empty one that ends the reading.
    expect(reads).toHaveBeenCalledTimes(2);
    await expectSameMarks();
  });

  it("does not make the list again when it still fits", async () => {
    await db.putCharacter(character("a", PAGES[0] as string));
    const reads = vi.spyOn(IDBObjectStore.prototype, "getAll");
    await start();
    expect(reads).not.toHaveBeenCalled();
    expect(told).toEqual([]);
  });
});

describe("Auto-Scan and sleeping pages", () => {
  beforeEach(() => {
    tabs = [
      { id: 1, url: PAGES[0] as string },
      { id: 2, url: PAGES[1] as string },
    ];
  });

  it("is stored as on before the panel or the page is told", async () => {
    expect(local[SCAN_OFF]).toBe(true);
    const seen: unknown[] = [];
    connect({
      name: PANEL_PORT,
      onDisconnect: { addListener: () => undefined },
      postMessage: (message: PortMessage) => {
        if (message.type === "SCAN") seen.push(local[SCAN_OFF]);
      },
    });
    await settled();
    const sendMessage = vi.spyOn(chrome.tabs, "sendMessage").mockImplementation((async () => {
      seen.push(local[SCAN_OFF]);
    }) as never);
    await toggle(1, true);
    expect(sendMessage).toHaveBeenCalled();
    expect(seen).toEqual([undefined, undefined]);
  });

  it("resumes after a reload, also when the background was asleep", async () => {
    await toggle(1, true);
    await start();
    expect(await backgroundNeeded(PAGES[1] as string)).toBe(true);
    expect((await ready(PAGES[1] as string, 1)).autoScan).toBe(true);
    expect((await ready(PAGES[1] as string, 2)).autoScan).toBe(false);
  });

  it("lets pages sleep again once the last tab has stopped", async () => {
    await toggle(1, true);
    await toggle(2, true);
    await toggle(1, false);
    await state.flushState();
    expect(await backgroundNeeded(PAGES[3] as string)).toBe(true);
    await toggle(2, false);
    await state.flushState();
    expect(await backgroundNeeded(PAGES[3] as string)).toBe(false);
  });

  it("drops a closed tab at the next page load", async () => {
    await toggle(1, true);
    tabs = tabs.filter(({ id }) => id !== 1);
    await ready(PAGES[1] as string, 2);
    await settled();
    expect(state.getSnapshot().autoScan).toEqual({});
    expect(await backgroundNeeded(PAGES[3] as string)).toBe(false);
  });

  it("does not stay on after the browser restarts", async () => {
    await toggle(1, true);
    session = {};
    await start();
    expect(await backgroundNeeded(PAGES[3] as string)).toBe(false);
  });
});
