import { PORTRAIT_PREFIX } from "@charviz/shared";
import type { ExtensionSnapshot, PipelineState } from "@charviz/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";

type StorageData = Record<string, unknown>;

interface MockSession {
  data: StorageData;
  setCalls: StorageData[];
  removeCalls: string[][];
  getKeysCalls: number;
  setError: (items: StorageData) => Error | null;
  get: ReturnType<typeof vi.fn>;
  set: ReturnType<typeof vi.fn>;
  remove: ReturnType<typeof vi.fn>;
  getKeys?: ReturnType<typeof vi.fn>;
}

function createMockSession(initial: StorageData = {}, includeGetKeys = true): MockSession {
  const session: MockSession = {
    data: { ...initial },
    setCalls: [],
    removeCalls: [],
    getKeysCalls: 0,
    setError: () => null,
    get: vi.fn(async (keys?: string | string[] | null) => {
      if (keys == null) return { ...session.data };
      const list = typeof keys === "string" ? [keys] : keys;
      const out: StorageData = {};
      for (const key of list) {
        if (key in session.data) out[key] = session.data[key];
      }
      return out;
    }),
    set: vi.fn(async (items: StorageData) => {
      const err = session.setError(items);
      if (err) throw err;
      session.setCalls.push(structuredClone(items));
      Object.assign(session.data, structuredClone(items));
    }),
    remove: vi.fn(async (keys: string | string[]) => {
      const list = typeof keys === "string" ? [keys] : keys;
      session.removeCalls.push([...list]);
      for (const key of list) delete session.data[key];
    }),
  };
  if (includeGetKeys) {
    session.getKeys = vi.fn(async () => {
      session.getKeysCalls++;
      return Object.keys(session.data);
    });
  }
  return session;
}

function installChrome(session: MockSession): void {
  vi.stubGlobal("chrome", {
    storage: {
      session,
    },
  });
}

function makeRun(
  runId: string,
  options: {
    imageDataUrl?: string | null;
    seed?: number;
    savedSeed?: number | null;
    embedding?: number[];
  } = {},
): PipelineState {
  const seed = options.seed ?? 1;
  return {
    runId,
    status: "done",
    steps: {
      filter: "done",
      gate: "done",
      embed: "done",
      extract: "done",
      render: "done",
    },
    input: {
      text: `Passage for ${runId}`,
      context: "",
      chapter: "Ch 1",
      url: "https://example.test/ch1",
      novelKey: "example.test",
      mode: "manual",
    },
    result: {
      mode: "new",
      matchedCharacterId: null,
      matchedName: null,
      name: `Char ${runId}`,
      traits: {
        hair: "unspecified",
        eyes: "unspecified",
        outfit: "unspecified",
        build: "unspecified",
        accessories: "unspecified",
        extra: "unspecified",
      },
      imagePrompt: "A portrait",
      artStyle: "illustrated_fantasy",
      isEdit: false,
      imageDataUrl: options.imageDataUrl ?? `data:image/webp;base64,${runId}`,
      seed,
      embedding: options.embedding ?? [0.1, 0.2],
      savedCharacterId: options.savedSeed === seed ? `char-${runId}` : null,
      savedSeed: options.savedSeed ?? null,
    },
    error: null,
    skip: null,
  };
}

async function loadState(session: MockSession) {
  vi.resetModules();
  installChrome(session);
  const mod = await import("../apps/extension/src/background/state");
  await mod.stateReady;
  return mod;
}

describe("light session state", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("writes only charviz_scan and emits scan on counter updates", async () => {
    const session = createMockSession();
    const state = await loadState(session);
    const events: string[] = [];
    state.subscribe((change) => events.push(change));

    state.showRun(makeRun("r1"));
    await state.flushState();

    const key = `${PORTRAIT_PREFIX}r1:1`;
    expect(session.data[key]).toEqual({
      imageDataUrl: "data:image/webp;base64,r1",
      embedding: [0.1, 0.2],
    });
    expect(state.getSnapshot().current?.result?.imageDataUrl).toBe(key);
    expect(state.getSnapshot().current?.result?.embedding).toEqual([]);

    session.setCalls.length = 0;
    events.length = 0;

    state.setAutoScan(42, { enabled: true, scanned: 1, skipped: 1, queued: 0, readable: true });
    state.setAutoScan(42, { enabled: true, scanned: 2, skipped: 2, queued: 0, readable: true });
    await state.flushState();

    expect(events).toEqual(["scan", "scan"]);
    expect(session.setCalls).toHaveLength(2);
    for (const call of session.setCalls) {
      expect(Object.keys(call)).toEqual(["charviz_scan"]);
    }
  });

  it("restores portrait image and embedding via withPortrait", async () => {
    const session = createMockSession();
    const state = await loadState(session);

    state.showRun(makeRun("r1", { embedding: [0.5, 0.6, 0.7] }));
    await state.flushState();

    const light = state.getSnapshot().current!;
    expect(light.result?.imageDataUrl).toBe(`${PORTRAIT_PREFIX}r1:1`);
    expect(light.result?.embedding).toEqual([]);

    const full = await state.withPortrait(light);
    expect(full.result?.imageDataUrl).toBe("data:image/webp;base64,r1");
    expect(full.result?.embedding).toEqual([0.5, 0.6, 0.7]);
  });

  it("removes portrait keys when runs are evicted from history or replaced after saving", async () => {
    const session = createMockSession();
    const state = await loadState(session);

    // Fill current + 6 history entries (7 unsaved total).
    for (let i = 1; i <= 7; i++) {
      state.showRun(makeRun(`r${i}`));
    }
    await state.flushState();

    for (let i = 1; i <= 7; i++) {
      expect(session.data[`${PORTRAIT_PREFIX}r${i}:1`]).toBeDefined();
    }

    // Adding an 8th unsaved run evicts r1 from history and deletes its portrait key.
    state.showRun(makeRun("r8"));
    await state.flushState();

    expect(session.data[`${PORTRAIT_PREFIX}r1:1`]).toBeUndefined();
    expect(session.removeCalls.flat()).toContain(`${PORTRAIT_PREFIX}r1:1`);
    expect(session.data[`${PORTRAIT_PREFIX}r8:1`]).toBeDefined();

    // Mark current (r8) as saved, then replace it with r9 -> r8 is not moved to history and its key is deleted.
    state.showRun(makeRun("r8", { savedSeed: 1, imageDataUrl: `${PORTRAIT_PREFIX}r8:1` }));
    await state.flushState();
    state.showRun(makeRun("r9"));
    await state.flushState();

    expect(session.data[`${PORTRAIT_PREFIX}r8:1`]).toBeUndefined();
    expect(session.removeCalls.flat()).toContain(`${PORTRAIT_PREFIX}r8:1`);
    expect(session.data[`${PORTRAIT_PREFIX}r9:1`]).toBeDefined();
  });

  it("drops oldest unsaved portraits on over-quota errors until the write succeeds", async () => {
    const session = createMockSession();
    const state = await loadState(session);

    state.showRun(makeRun("r1"));
    state.showRun(makeRun("r2"));
    state.showRun(makeRun("r3"));
    await state.flushState();

    // Fail writes while more than 1 history entry remains.
    let failCount = 0;
    session.setError = () => {
      if (failCount < 2) {
        failCount++;
        return new Error("Resource::kQuotaBytes quota exceeded");
      }
      return null;
    };

    state.showRun(makeRun("r4"));
    await state.flushState();

    // r1 (oldest) dropped, r2 dropped, then write succeeds with r3 in history and r4 as current.
    expect(state.getSnapshot().current?.runId).toBe("r4");
    expect(state.getSnapshot().history.map((r) => r.runId)).toEqual(["r3"]);
    expect(session.data[`${PORTRAIT_PREFIX}r1:1`]).toBeUndefined();
    expect(session.data[`${PORTRAIT_PREFIX}r2:1`]).toBeUndefined();
    expect(session.data[`${PORTRAIT_PREFIX}r3:1`]).toBeDefined();
    expect(session.data[`${PORTRAIT_PREFIX}r4:1`]).toBeDefined();
  });

  it("cleans up orphaned portrait keys on wake", async () => {
    const keepKey = `${PORTRAIT_PREFIX}keep:1`;
    const orphanKey = `${PORTRAIT_PREFIX}orphan:1`;
    const savedSnapshot: ExtensionSnapshot = {
      current: makeRun("keep", { imageDataUrl: keepKey, embedding: [] }),
      history: [],
      pinnedReference: null,
      autoScan: {},
      focusCharacterId: null,
      codexRevision: 0,
    };

    const session = createMockSession(
      {
        charviz_state: savedSnapshot,
        [keepKey]: { imageDataUrl: "data:image/webp;base64,keep", embedding: [1] },
        [orphanKey]: { imageDataUrl: "data:image/webp;base64,orphan", embedding: [2] },
      },
      true,
    );

    await loadState(session);

    expect(session.getKeysCalls).toBe(1);
    expect(session.data[keepKey]).toBeDefined();
    expect(session.data[orphanKey]).toBeUndefined();
    expect(session.removeCalls.flat()).toEqual([orphanKey]);
  });

  it("cleans up orphaned portrait keys on wake using get(null) when getKeys is absent", async () => {
    const keepKey = `${PORTRAIT_PREFIX}keep:1`;
    const orphanKey = `${PORTRAIT_PREFIX}orphan:1`;
    const savedSnapshot: ExtensionSnapshot = {
      current: makeRun("keep", { imageDataUrl: keepKey, embedding: [] }),
      history: [],
      pinnedReference: null,
      autoScan: {},
      focusCharacterId: null,
      codexRevision: 0,
    };

    const session = createMockSession(
      {
        charviz_state: savedSnapshot,
        [keepKey]: { imageDataUrl: "data:image/webp;base64,keep", embedding: [1] },
        [orphanKey]: { imageDataUrl: "data:image/webp;base64,orphan", embedding: [2] },
      },
      false,
    );

    await loadState(session);

    expect(session.data[keepKey]).toBeDefined();
    expect(session.data[orphanKey]).toBeUndefined();
    expect(session.removeCalls.flat()).toEqual([orphanKey]);
  });

  it("handles a missing portrait key gracefully in both background and panel", async () => {
    const missingKey = `${PORTRAIT_PREFIX}missing:1`;
    const session = createMockSession();
    const state = await loadState(session);

    const run = makeRun("missing", { imageDataUrl: missingKey, embedding: [] });
    await expect(state.withPortrait(run)).rejects.toThrow("no longer available");

    const { withPortraits } = await import(
      "../apps/extension/src/sidepanel/hooks/useExtensionState"
    );
    const snapshot: ExtensionSnapshot = {
      current: run,
      history: [run],
      pinnedReference: null,
      autoScan: {},
      focusCharacterId: null,
      codexRevision: 0,
    };

    const hydrated = await withPortraits(snapshot);
    expect(hydrated.current?.result?.imageDataUrl).toBeNull();
    expect(hydrated.history[0]?.result?.imageDataUrl).toBeNull();
  });

  it("keeps saving and telling panels after one listener throws", async () => {
    const session = createMockSession();
    const state = await loadState(session);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const unsubscribe = state.subscribe(() => {
      throw new Error("Attempting to use a disconnected port object");
    });
    const healthy = vi.fn();
    state.subscribe(healthy);

    state.showRun(makeRun("a"));
    await state.flushState();
    expect(healthy).toHaveBeenCalledTimes(1);

    unsubscribe();
    state.showRun(makeRun("b"));
    await state.flushState();
    expect(healthy).toHaveBeenCalledTimes(2);
    expect((session.data.charviz_state as ExtensionSnapshot).current?.runId).toBe("b");
  });

  it("keeps saving after a portrait cannot be removed", async () => {
    const session = createMockSession();
    const state = await loadState(session);
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    state.showRun(makeRun("a", { seed: 1 }));
    await state.flushState();
    session.remove.mockRejectedValueOnce(new Error("remove failed"));
    state.showRun(makeRun("a", { seed: 2 }));
    state.showRun(makeRun("b"));
    await state.flushState();
    expect((session.data.charviz_state as ExtensionSnapshot).current?.runId).toBe("b");
  });

  it("stores the new state before removing the old portrait", async () => {
    const session = createMockSession();
    const state = await loadState(session);

    state.showRun(makeRun("a", { seed: 1 }));
    await state.flushState();
    session.remove.mockImplementationOnce(async () => {
      const stored = (session.data.charviz_state as ExtensionSnapshot).current?.result?.imageDataUrl;
      expect(stored).toBe(`${PORTRAIT_PREFIX}a:2`);
      expect(session.data).toHaveProperty([stored as string]);
    });
    state.showRun(makeRun("a", { seed: 2 }));
    await state.flushState();
    expect(session.remove).toHaveBeenCalledWith([`${PORTRAIT_PREFIX}a:1`]);
  });
});
