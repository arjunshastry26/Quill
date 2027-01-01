import type { ApiErrorBody, CharacterExtraction, PortraitQuota } from "@charviz/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkerEnv } from "../apps/worker/src/env";
import worker, { QuotaCounter } from "../apps/worker/src/index";
import { isBase64 } from "../apps/worker/src/render";

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(24),
]).toString("base64");
const traits = {
  hair: "disheveled",
  eyes: "unspecified",
  outfit: "band t-shirt",
  build: "unspecified",
  accessories: "unspecified",
  extra: "unspecified",
};
const extraction: CharacterExtraction = {
  mode: "new",
  matched_character_id: null,
  character_name: "Ethan",
  traits,
  setting_hint: "attic",
  image_prompt: "A young man in an attic",
};

const fetchMock = vi.fn<typeof fetch>();
const aiRun = vi.fn<WorkerEnv["AI"]["run"]>();
/** The real counters, each over its own Map and handling one request at a time as Cloudflare does. */
function quotaNamespace(vars: Partial<WorkerEnv> = {}): WorkerEnv["QUOTA"] {
  const counters = new Map<unknown, ReturnType<typeof quotaCounter>>();
  return {
    idFromName: (name) => name,
    get: (name) => {
      const counter = counters.get(name) ?? quotaCounter(vars);
      counters.set(name, counter);
      return counter;
    },
  };
}
function quotaCounter(vars: Partial<WorkerEnv>): ReturnType<WorkerEnv["QUOTA"]["get"]> {
  const data = new Map<string, unknown>();
  const storage = {
    get: async <T,>(key: string) => structuredClone(data.get(key)) as T | undefined,
    put: async (key: string, value: unknown) => void data.set(key, structuredClone(value)),
    deleteAll: async () => data.clear(),
  };
  const counter = new QuotaCounter({ storage }, vars as WorkerEnv);
  let queue: Promise<unknown> = Promise.resolve();
  return {
    fetch: (url, init) => {
      const next = queue.then(() => counter.fetch(new Request(url, init)));
      queue = next;
      return next;
    },
  };
}
const baseEnv: WorkerEnv = {
  AI: { run: aiRun },
  QUOTA: quotaNamespace({ PORTRAITS_PER_USER: "1000", PORTRAITS_PER_DAY: "1000" }),
  SARVAM_API_KEY: "sk-test",
  ALLOWED_ORIGIN: "*",
};

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(Math, "random").mockReturnValue(0);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  fetchMock.mockReset();
  aiRun.mockReset();
});

function reply(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}
function post(path: string, body: unknown, env = baseEnv, headers: Record<string, string> = {}) {
  const request = new Request(`https://proxy.test${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return worker.fetch(request, env);
}
const ANA = "11111111-1111-4111-8111-111111111111";
const BEN = "22222222-2222-4222-8222-222222222222";
const urlFor = (path: string, client?: string) =>
  `https://proxy.test${path}${client === undefined ? "" : `?client=${client}`}`;

function postForm(fields: Record<string, string | Blob>, env = baseEnv, client?: string) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  return worker.fetch(
    new Request(urlFor("/render", client), { method: "POST", body: form }),
    env,
  );
}
async function quotaOf(client: string | undefined, env: WorkerEnv): Promise<PortraitQuota> {
  const request = new Request(urlFor("/quota", client));
  return (await (await worker.fetch(request, env)).json()) as PortraitQuota;
}
function sent(index = 0): { url: string; headers: Headers; body: Record<string, unknown> } {
  const [url, init] = fetchMock.mock.calls[index] as [string, RequestInit];
  return {
    url,
    headers: new Headers(init.headers),
    body: JSON.parse(init.body as string) as Record<string, unknown>,
  };
}
async function errorOf(response: Response): Promise<ApiErrorBody> {
  return (await response.json()) as ApiErrorBody;
}
async function renderedForm(index = 0): Promise<FormData> {
  const { body, contentType } = (aiRun.mock.calls[index] as Parameters<typeof aiRun>)[1].multipart;
  return new Response(body, { headers: { "content-type": contentType } }).formData();
}
function chatReply(content: unknown) {
  return reply({
    choices: [
      { message: { content: typeof content === "string" ? content : JSON.stringify(content) } },
    ],
    usage: {
      prompt_tokens: 900,
      completion_tokens: 120,
      prompt_tokens_details: { cached_tokens: 700 },
    },
  });
}

describe("GET /health and CORS", () => {
  it("reports configuration without auth", async () => {
    const response = await worker.fetch(new Request("https://proxy.test/health"), {
      ...baseEnv,
      PROXY_TOKEN: "secret",
    });
    expect(await response.json()).toEqual({
      ok: true,
      service: "charviz-proxy",
      hasSarvamKey: true,
      hasAI: true,
      authRequired: true,
    });
  });
  it("answers preflight with 204", async () => {
    const response = await worker.fetch(
      new Request("https://proxy.test/gate", { method: "OPTIONS" }),
      { ...baseEnv, PROXY_TOKEN: "secret" },
    );
    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(response.headers.get("access-control-allow-headers")).toContain("authorization");
  });
  it("honours an origin list", async () => {
    const env = { ...baseEnv, ALLOWED_ORIGIN: "https://a.test, chrome-extension://abc" };
    fetchMock.mockImplementation(async () => reply({}, 400));
    const allowed = await post("/gate", { text: "x" }, env, { origin: "chrome-extension://abc" });
    expect(allowed.headers.get("access-control-allow-origin")).toBe("chrome-extension://abc");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const denied = await post("/gate", { text: "x" }, env, { origin: "https://evil.test" });
    expect(denied.status).toBe(403);
    expect(denied.headers.get("access-control-allow-origin")).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("auth and routing", () => {
  it("requires the bearer token when one is configured", async () => {
    const env = { ...baseEnv, PROXY_TOKEN: "secret" };
    for (const headers of [{}, { authorization: "Bearer wrong" }, { authorization: "secret" }]) {
      const response = await post("/gate", { text: "x" }, env, headers as Record<string, string>);
      expect(response.status).toBe(401);
      expect(response.headers.get("access-control-allow-origin")).toBe("*");
      expect(await errorOf(response)).toMatchObject({ code: "UNAUTHORIZED", retryable: false });
    }
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockResolvedValue(reply({}, 400));
    await post("/gate", { text: "x" }, env, { authorization: "Bearer secret" });
    expect(fetchMock).toHaveBeenCalledOnce();
  });
  it("uses the error envelope for bad routes, methods and bodies", async () => {
    const missing = await errorOf(await post("/constructor", {}));
    expect(missing).toMatchObject({ code: "NOT_FOUND", retryable: false });
    expect(missing.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect((await worker.fetch(new Request("https://proxy.test/gate"), baseEnv)).status).toBe(405);
    expect((await post("/gate", { text: "" })).status).toBe(400);
    expect((await post("/gate", { text: "x".repeat(70_000) })).status).toBe(413);
  });
  it("reads a body of any stated length, and never more than the limit allows", async () => {
    fetchMock.mockImplementation(async () => reply({}, 400));
    const LIMIT = 64 * 1024;
    /** Sends `size` bytes of JSON in 4 KB pieces, and reports how many bytes the Worker took. */
    const send = async (size: number, headers: Record<string, string> = {}) => {
      const json = new TextEncoder().encode(JSON.stringify({ text: "x" }).padEnd(size));
      let taken = 0;
      const body = new ReadableStream({
        type: "bytes",
        pull(controller) {
          const piece = json.slice(taken, taken + 4096);
          taken += piece.byteLength;
          if (piece.byteLength > 0) controller.enqueue(piece);
          if (taken >= size) controller.close();
          if (taken >= size) controller.byobRequest?.respond(0);
        },
      });
      const init = { method: "POST", headers, body, duplex: "half" };
      const response = await worker.fetch(new Request(urlFor("/gate"), init), baseEnv);
      return { code: (await errorOf(response)).code, taken };
    };
    // UPSTREAM_REJECTED is the stand-in for Sarvam answering, so the body was read and understood.
    const wrong = ["10", "60000"].map((length) => ({ "content-length": length }));
    for (const headers of [undefined, ...wrong]) {
      const read = vi.spyOn(ReadableStreamBYOBReader.prototype, "read");
      const fits = await send(LIMIT, headers);
      expect(fits).toEqual({ code: "UPSTREAM_REJECTED", taken: LIMIT });
      // 16 pieces arrive. The runtime gathers them, so the Worker itself runs only a few times.
      expect(read.mock.calls.length).toBeGreaterThan(0);
      expect(read.mock.calls.length).toBeLessThanOrEqual(3);
      read.mockRestore();
      const over = await send(LIMIT + 1, headers);
      expect(over.code).toBe("PAYLOAD_TOO_LARGE");
      const huge = await send(LIMIT * 20, headers);
      expect(huge.code).toBe("PAYLOAD_TOO_LARGE");
      expect(huge.taken).toBeLessThanOrEqual(LIMIT + 2 * 4096);
    }
    const honest = await send(LIMIT * 20, { "content-length": String(LIMIT * 20) });
    expect(honest).toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
    expect(honest.taken).toBeLessThanOrEqual(4096);
  });
  it("explains a missing Sarvam key", async () => {
    const response = await post("/gate", { text: "x" }, { AI: baseEnv.AI, QUOTA: baseEnv.QUOTA });
    expect(await errorOf(response)).toMatchObject({ code: "MISSING_SARVAM_KEY" });
  });
});

describe("POST /gate", () => {
  const prism = {
    model: "sarvam-prism",
    answers: {
      has_visuals: { type: "noul", noul: 0.96 },
      action: {
        type: "choice",
        choice: "new_character",
        confidence: 0.85,
        probabilities: { new_character: 0.9, trait_update: 0.08, ignore: 0.02 },
      },
      richness: { type: "score", score: 3.42, confidence: 0.78 },
    },
    usage: { input_tokens: 210, output_tokens: 0 },
  };

  it("sends only permitted fields", async () => {
    fetchMock.mockResolvedValue(reply(prism));
    const response = await post("/gate", { text: " Ethan wore red. " });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ answers: prism.answers, usage: prism.usage });
    const { url, headers, body } = sent();
    expect(url).toBe("https://api.sarvam.ai/v2/systemone");
    expect(headers.get("api-subscription-key")).toBe("sk-test");
    expect(Object.keys(body).sort()).toEqual(["model", "questions", "state"]);
    expect(body.state).toBe("Ethan wore red.");
    const questions = body.questions as Record<string, object>;
    expect(Object.keys(questions)).toEqual(["has_visuals", "action", "richness"]);
    for (const question of Object.values(questions)) {
      expect(Object.keys(question).sort()).toEqual(["criteria", "instructions", "type"]);
    }
  });
  it("retries 429 and 503 once", async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValueOnce(reply({}, 503)).mockResolvedValueOnce(reply(prism));
    const recovered = post("/gate", { text: "x" });
    await vi.runAllTimersAsync();
    expect((await recovered).status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => reply({}, 429));
    const limited = post("/gate", { text: "x" });
    await vi.runAllTimersAsync();
    expect(await errorOf(await limited)).toMatchObject({ retryable: true, upstreamStatus: 429 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it.each([
    [400, 502, "UPSTREAM_REJECTED"],
    [403, 403, "INVALID_SARVAM_KEY"],
    [422, 502, "UPSTREAM_REJECTED"],
  ])("never retries %i", async (upstream, status, code) => {
    fetchMock.mockImplementation(async () => reply({ error: { message: "no" } }, upstream));
    const response = await post("/gate", { text: "x" });
    expect(response.status).toBe(status);
    expect(await errorOf(response)).toMatchObject({
      code,
      retryable: false,
      upstreamStatus: upstream,
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });
  it("times out after 15 seconds without retrying", async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(() => new Promise(() => undefined));
    const pending = post("/gate", { text: "x" });
    await vi.advanceTimersByTimeAsync(15_000);
    const response = await pending;
    expect(response.status).toBe(504);
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});

describe("POST /embed", () => {
  const embedding = new Array<number>(768).fill(0.036);

  it("adds the prefix and omits dimensions", async () => {
    fetchMock.mockImplementation(async () =>
      reply({ data: [{ embedding }], usage: { prompt_tokens: 28, total_tokens: 28 } }),
    );
    const response = await post("/embed", { text: "  Ethan  " });
    expect(await response.json()).toEqual({
      embedding,
      usage: { prompt_tokens: 28, total_tokens: 28 },
    });
    expect(sent().url).toBe("https://api.sarvam.ai/v2/embeddings");
    expect(sent().body).toEqual({
      model: "embeddinggemma-2",
      input: "task: sentence similarity | query: Ethan",
    });
    await post("/embed", { text: "a".repeat(4000) });
    expect((sent(1).body.input as string).length).toBeLessThan(4000);
  });
  it("rejects vectors of the wrong size", async () => {
    fetchMock.mockResolvedValue(reply({ data: [{ embedding: [1, 2] }] }));
    expect((await errorOf(await post("/embed", { text: "x" }))).code).toBe("UPSTREAM_BAD_RESPONSE");
  });
});

describe("POST /extract", () => {
  const request = { passage: "Ethan wore red.", artStyle: "ink", matchedProfiles: [] };
  const known = { id: "id-1", name: "Ethan", traits };

  it("sends the documented payload with a static system prompt", async () => {
    fetchMock.mockImplementation(async () => chatReply(extraction));
    const response = await post("/extract", request);
    expect(await response.json()).toEqual({
      data: extraction,
      usage: { prompt_tokens: 900, completion_tokens: 120, cached_tokens: 700 },
    });
    await post("/extract", {
      passage: "Clara.",
      artStyle: "charcoal",
      context: "Library",
      matchedProfiles: [known],
    });
    const first = sent(0);
    const second = sent(1);
    expect(first.url).toBe("https://api.sarvam.ai/v2/chat/completions");
    expect(first.body).toMatchObject({
      model: "sarvam-105b-conversations",
      max_tokens: 600,
      temperature: 0.2,
      stream: false,
      n: 1,
      response_format: {
        type: "json_schema",
        json_schema: { name: "character_extraction", strict: true },
      },
    });
    const messages = [first, second].map(
      ({ body }) => body.messages as { role: string; content: string }[],
    );
    expect(messages[0]?.[0]?.role).toBe("system");
    expect(messages[0]?.[0]?.content).toBe(messages[1]?.[0]?.content);
    expect(messages[1]?.[1]?.content).toContain('"id":"id-1"');
    expect(messages[1]?.[1]?.content).toContain("charcoal");
  });
  it("strips markdown fences and rejects malformed output", async () => {
    fetchMock.mockResolvedValueOnce(chatReply("```json\n" + JSON.stringify(extraction) + "\n```"));
    expect((await post("/extract", request)).status).toBe(200);
    fetchMock.mockResolvedValueOnce(chatReply('{"mode":"new"'));
    expect(await errorOf(await post("/extract", request))).toMatchObject({
      code: "EXTRACT_INVALID_JSON",
      retryable: true,
    });
  });
  it("never returns an update for an unknown character", async () => {
    const update = {
      ...extraction,
      mode: "update",
      matched_character_id: "invented",
      image_prompt: "Keeping the same face from the reference portrait",
    };
    fetchMock.mockImplementation(async () => chatReply({ ...update, character_name: "Clara" }));
    const response = await post("/extract", { ...request, matchedProfiles: [known] });
    const { data } = (await response.json()) as { data: CharacterExtraction };
    expect(data).toMatchObject({ mode: "new", matched_character_id: null });
    expect(data.image_prompt).not.toContain("reference portrait");

    fetchMock.mockImplementation(async () => chatReply(update));
    const byName = await post("/extract", { ...request, matchedProfiles: [known] });
    expect(((await byName.json()) as { data: CharacterExtraction }).data).toMatchObject({
      mode: "update",
      matched_character_id: "id-1",
    });
  });
  it("forces a new character on request", async () => {
    fetchMock.mockResolvedValue(chatReply({ ...extraction, mode: "skip", image_prompt: "" }));
    const response = await post("/extract", {
      ...request,
      matchedProfiles: [known],
      forceNew: true,
    });
    const { data } = (await response.json()) as { data: CharacterExtraction };
    expect(data.mode).toBe("new");
    expect(data.image_prompt).toContain("band t-shirt");
    expect(JSON.stringify(sent().body)).not.toContain("id-1");
  });

  it("clamps oversized model traits to the request limit", async () => {
    const longOutfit = "x".repeat(700);
    fetchMock.mockResolvedValue(
      chatReply({ ...extraction, traits: { ...extraction.traits, outfit: longOutfit } }),
    );
    const response = await post("/extract", request);
    const { data } = (await response.json()) as { data: CharacterExtraction };
    expect(data.traits.outfit).toHaveLength(500);
  });

  it("accepts a saved profile whose traits exceed the limit", async () => {
    fetchMock.mockResolvedValue(chatReply(extraction));
    const traits = { ...extraction.traits, outfit: "x".repeat(700) };
    const response = await post("/extract", {
      ...request,
      matchedProfiles: [{ id: "id-1", name: "Mira", traits }],
    });
    expect(response.status).toBe(200);
    expect(JSON.stringify(sent().body)).not.toContain("x".repeat(501));
  });
});

describe("POST /render", () => {
  it("builds an explicit 1024x1024 form without steps", async () => {
    aiRun.mockResolvedValue({ image: `data:image/png;base64,${PNG}` });
    const response = await postForm({ prompt: "A portrait" });
    expect(await response.json()).toEqual({
      imageBase64: PNG,
      mimeType: "image/png",
      isEdit: false,
      estimatedNeurons: 104.2,
    });
    expect(aiRun.mock.calls[0]?.[0]).toBe("@cf/black-forest-labs/flux-2-klein-4b");
    const form = await renderedForm();
    expect(Array.from(form.keys()).sort()).toEqual(["height", "prompt", "width"]);
    expect(form.get("width")).toBe("1024");
    expect(form.get("height")).toBe("1024");
  });
  it("attaches the reference image for edits and detects JPEG output", async () => {
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(27)]);
    aiRun.mockResolvedValue({ image: jpeg.toString("base64") });
    const response = await postForm({
      prompt: "Edit",
      seed: "7",
      input_image_0: new Blob([new Uint8Array([1, 2, 3])], { type: "image/jpeg" }),
    });
    expect(await response.json()).toMatchObject({
      isEdit: true,
      estimatedNeurons: 109.57,
      mimeType: "image/jpeg",
    });
    const form = await renderedForm();
    const file = form.get("input_image_0") as File;
    expect(file.type).toBe("image/jpeg");
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
    expect(form.get("seed")).toBe("7");
  });
  it("maps error 3030 to CONTENT_FLAGGED without retrying", async () => {
    aiRun.mockRejectedValue(new Error("3030: Your output has been flagged."));
    const response = await postForm({ prompt: "x" });
    expect(response.status).toBe(422);
    expect(await errorOf(response)).toMatchObject({ code: "CONTENT_FLAGGED", retryable: false });
    expect(aiRun).toHaveBeenCalledOnce();
  });
  it("uses up everyone's portraits when Cloudflare's allowance runs out", async () => {
    const env = { ...baseEnv, QUOTA: quotaNamespace() };
    aiRun.mockRejectedValue(
      new Error("4006: you have used up your daily free allocation of 10,000 neurons"),
    );
    const response = await postForm({ prompt: "x" }, env);
    expect(await errorOf(response)).toMatchObject({
      code: "SERVICE_LIMIT_REACHED",
      retryable: false,
    });
    expect(aiRun).toHaveBeenCalledOnce();
    expect(await quotaOf(BEN, env)).toMatchObject({ used: 0, left: 0 });
  });
  it("retries once when at capacity, with a fresh form", async () => {
    vi.useFakeTimers();
    aiRun
      .mockRejectedValueOnce(new Error("3040: Capacity temporarily exceeded"))
      .mockResolvedValueOnce({ image: PNG });
    const pending = postForm({ prompt: "again" });
    // Body parsing uses real I/O, so step the clock until the request settles.
    let settled = false;
    void pending.finally(() => (settled = true));
    while (!settled) await vi.advanceTimersByTimeAsync(100);
    expect((await pending).status).toBe(200);
    expect(aiRun).toHaveBeenCalledTimes(2);
    expect((await renderedForm(1)).get("prompt")).toBe("again");
  });
  it("rejects empty output and unsupported input", async () => {
    aiRun.mockResolvedValue({ image: "" });
    expect((await errorOf(await postForm({ prompt: "x" }))).code).toBe("RENDER_BAD_RESPONSE");
    expect((await postForm({ prompt: "x", steps: "4" })).status).toBe(400);
    expect((await post("/render", { prompt: "x" })).status).toBe(415);
  });
  it("checks the whole picture without matching every character of a good one", async () => {
    const middle = Math.floor(PNG.length / 2);
    for (const bad of ["!", " ", "\n", "=", "-", "\u00e9"]) {
      aiRun.mockResolvedValue({ image: PNG.slice(0, middle) + bad + PNG.slice(middle + 1) });
      const response = await postForm({ prompt: "x" });
      expect(response.status).toBe(502);
      expect((await errorOf(response)).code).toBe("RENDER_BAD_RESPONSE");
    }

    const pattern = /^[A-Za-z0-9+/]+={0,2}$/;
    const pieces = ["", "QUJD", "QUI=", "QQ==", "QR==", "A", "AB", "=", "==", "====", " ", "\n", "-"];
    for (const a of pieces) {
      for (const b of pieces) {
        for (const c of pieces) expect(isBase64(a + b + c)).toBe(pattern.test(a + b + c));
      }
    }

    const test = vi.spyOn(RegExp.prototype, "test");
    const good = isBase64("QUJD".repeat(1000));
    const matched = test.mock.calls.length;
    test.mockRestore();
    expect([good, matched]).toEqual([true, 0]);
  });
});

describe("daily portraits", () => {
  const limited = (user: string, day: string): WorkerEnv => ({
    ...baseEnv,
    QUOTA: quotaNamespace({ PORTRAITS_PER_USER: user, PORTRAITS_PER_DAY: day }),
  });
  const paint = (env: WorkerEnv, client?: string) => postForm({ prompt: "x" }, env, client);
  beforeEach(() => aiRun.mockResolvedValue({ image: PNG }));

  it("counts each person separately and stops at their limit", async () => {
    const env = limited("2", "10");
    expect((await paint(env, ANA)).status).toBe(200);
    expect(await quotaOf(ANA, env)).toMatchObject({ used: 1, limit: 2, left: 1 });
    expect((await paint(env, ANA)).status).toBe(200);
    const refused = await paint(env, ANA);
    expect(refused.status).toBe(429);
    expect(await errorOf(refused)).toMatchObject({ code: "DAILY_LIMIT_REACHED", retryable: false });
    expect(aiRun).toHaveBeenCalledTimes(2);
    expect(await quotaOf(BEN, env)).toMatchObject({ used: 0, left: 2 });
  });
  it("stops everyone at the daily total and shows what is really left", async () => {
    const env = limited("3", "4");
    for (let i = 0; i < 3; i += 1) await paint(env, ANA);
    expect(await quotaOf(BEN, env)).toMatchObject({ used: 0, limit: 3, left: 1 });
    expect((await paint(env, BEN)).status).toBe(200);
    expect(await errorOf(await paint(env, BEN))).toMatchObject({ code: "SERVICE_LIMIT_REACHED" });
  });
  it("never goes over when requests arrive together", async () => {
    const env = limited("3", "100");
    const all = await Promise.all(Array.from({ length: 8 }, () => paint(env, ANA)));
    expect(all.filter((response) => response.status === 200)).toHaveLength(3);
    expect(aiRun).toHaveBeenCalledTimes(3);
  });
  it("gives a portrait back when it fails, and does not count bad requests", async () => {
    const env = limited("2", "10");
    aiRun.mockRejectedValueOnce(new Error("3030: Your output has been flagged."));
    expect((await paint(env, ANA)).status).toBe(422);
    expect((await postForm({}, env, ANA)).status).toBe(400);
    expect(await quotaOf(ANA, env)).toMatchObject({ used: 0, left: 2 });
  });
  it("stops before the costly steps once the portraits are gone", async () => {
    expect((await post("/embed", { text: "x" }, limited("0", "10"))).status).toBe(429);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("starts again at 00:00 UTC", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 0, 1, 23, 59) });
    const env = limited("1", "1");
    await paint(env, ANA);
    expect(await quotaOf(ANA, env)).toMatchObject({ left: 0, resetsAt: Date.UTC(2026, 0, 2) });
    vi.setSystemTime(Date.UTC(2026, 0, 2));
    expect(await quotaOf(ANA, env)).toMatchObject({ used: 0, left: 1 });
  });
  it("puts installs without a valid id on one shared allowance", async () => {
    const env = limited("1", "10");
    await paint(env);
    expect((await paint(env, "__proto__")).status).toBe(429);
    expect((await paint(env, ANA)).status).toBe(200);
  });
  it("uses the default limits when none are set", async () => {
    const env = { ...baseEnv, QUOTA: quotaNamespace() };
    expect(await quotaOf(ANA, env)).toMatchObject({ used: 0, limit: 10, left: 10 });
  });
  describe("text checks", () => {
    const checked = (user: string, day: string) => ({
      ...baseEnv,
      QUOTA: quotaNamespace({ CHECKS_PER_USER: user, CHECKS_PER_DAY: day }),
    });
    const bodies = {
      "/gate": { text: "x" },
      "/embed": { text: "x" },
      "/extract": { passage: "x", context: "", artStyle: "ink", matchedProfiles: [] },
    };
    type Path = keyof typeof bodies;
    const check = async (env: WorkerEnv, path: Path = "/gate", client = ANA) =>
      (await errorOf(await post(`${path}?client=${client}`, bodies[path], env))).code;
    beforeEach(() => fetchMock.mockImplementation(async () => reply({}, 400)));

    it("counts every route that Sarvam bills, and then no longer calls it", async () => {
      const env = checked("3", "10");
      const paths = Object.keys(bodies) as Path[];
      for (const path of paths) expect(await check(env, path)).toBe("UPSTREAM_REJECTED");
      expect(fetchMock).toHaveBeenCalledTimes(3);
      for (const path of paths) expect(await check(env, path)).toBe("DAILY_CHECK_LIMIT_REACHED");
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(await check(env, "/gate", BEN)).toBe("UPSTREAM_REJECTED");
    });
    it("stops everyone at the shared limit, until the next day", async () => {
      vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 0, 1, 23) });
      const env = checked("2", "3");
      await Promise.all([check(env), check(env), check(env, "/gate", BEN)]);
      expect(await check(env, "/gate", BEN)).toBe("SERVICE_CHECK_LIMIT_REACHED");
      expect(fetchMock).toHaveBeenCalledTimes(3);
      vi.setSystemTime(Date.UTC(2026, 0, 2));
      expect(await check(env)).toBe("UPSTREAM_REJECTED");
    });
    it("does not count invalid requests or touch the portraits", async () => {
      const env = checked("1", "10");
      expect((await post(`/gate?client=${ANA}`, { text: "" }, env)).status).toBe(400);
      expect(await check(env)).toBe("UPSTREAM_REJECTED");
      expect(await check(env)).toBe("DAILY_CHECK_LIMIT_REACHED");
      expect(await quotaOf(ANA, env)).toMatchObject({ used: 0, left: 10 });
    });
  });
  it("times out after 5 seconds when the quota object hangs without calling upstream", async () => {
    vi.useFakeTimers();
    const hangingQuota: WorkerEnv["QUOTA"] = {
      idFromName: (name) => name,
      get: () => ({
        fetch: () => new Promise<Response>(() => undefined),
      }),
    };
    const env: WorkerEnv = { ...baseEnv, QUOTA: hangingQuota };

    const quotaReq = worker.fetch(new Request(urlFor("/quota", ANA)), env);
    const embedReq = post(`/embed?client=${ANA}`, { text: "Ethan" }, env);
    const renderReq = postForm({ prompt: "A portrait" }, env, ANA);

    let settled = false;
    const all = Promise.all([quotaReq, embedReq, renderReq]).finally(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(4_900);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(100);
    const responses = await all;
    for (const response of responses) {
      expect(response.status).toBe(504);
      expect(await errorOf(response)).toMatchObject({
        code: "UPSTREAM_TIMEOUT",
        retryable: true,
      });
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(aiRun).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("clears the quota timeout timer when calls succeed", async () => {
    vi.useFakeTimers();
    const env = limited("2", "10");
    expect(await quotaOf(ANA, env)).toMatchObject({ used: 0, limit: 2, left: 2 });
    expect(vi.getTimerCount()).toBe(0);
  });
  /** Counts straight away, but answers the given actions 7 seconds late. */
  function slowQuota(slow: string[], vars: Partial<WorkerEnv> = {}) {
    const real = quotaNamespace(vars);
    const counter = real.get(real.idFromName("portraits"));
    const quota: WorkerEnv["QUOTA"] = {
      idFromName: (name) => name,
      get: () => ({
        fetch: async (url, init) => {
          const response = await counter.fetch(url, init);
          const { action } = JSON.parse(String(init?.body)) as { action: string };
          if (slow.includes(action)) await new Promise((done) => setTimeout(done, 7_000));
          return response;
        },
      }),
    };
    return { ...baseEnv, QUOTA: quota };
  }
  /** Paints one portrait, and returns the response plus the work left for after it. */
  async function paintSlowly(env: WorkerEnv) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const form = new FormData();
    form.append("prompt", "x");
    const background: Promise<unknown>[] = [];
    let response: Response | undefined;
    const painting = worker
      .fetch(new Request(urlFor("/render", ANA), { method: "POST", body: form }), env, {
        waitUntil: (work) => void background.push(work),
      })
      .then((result) => (response = result));
    // Form parsing runs on real time, so wait for the slow answer's timer before moving the clock.
    await vi.waitUntil(() => vi.getTimerCount() === 2);
    await vi.advanceTimersByTimeAsync(5_000);
    await painting;
    const finish = async () => {
      await vi.advanceTimersByTimeAsync(30_000);
      await Promise.all(background);
    };
    return { response: response as unknown as Response, finish };
  }
  it("gives a portrait back when the count is answered too late", async () => {
    const env = slowQuota(["take"]);
    const { response, finish } = await paintSlowly(env);
    expect(await errorOf(response)).toMatchObject({ code: "UPSTREAM_TIMEOUT", retryable: true });
    expect(aiRun).not.toHaveBeenCalled();
    expect(await quotaOf(ANA, env)).toMatchObject({ used: 1 });
    await finish();
    expect(await quotaOf(ANA, env)).toMatchObject({ used: 0 });
  });
  it("does not refund a late answer that refused the portrait", async () => {
    const env = slowQuota(["take"], { PORTRAITS_PER_USER: "0" });
    const { response, finish } = await paintSlowly(env);
    expect(response.status).toBe(504);
    await finish();
    expect(await quotaOf(ANA, env)).toMatchObject({ used: 0, left: 0 });
  });
  it("reports why the painting failed when the refund is slow", async () => {
    aiRun.mockRejectedValue(new Error("3030: Your output has been flagged."));
    const env = slowQuota(["refund"]);
    const { response, finish } = await paintSlowly(env);
    expect(await errorOf(response)).toMatchObject({ code: "CONTENT_FLAGGED", retryable: false });
    await finish();
    expect(await quotaOf(ANA, env)).toMatchObject({ used: 0 });
  });
  it("reports why the painting failed when the refund fails", async () => {
    aiRun.mockRejectedValue(new Error("3030: Your output has been flagged."));
    const counter = baseEnv.QUOTA.get("portraits");
    const quota: WorkerEnv["QUOTA"] = {
      idFromName: (name) => name,
      get: () => ({
        fetch: async (url, init) => {
          if (String(init?.body).includes("refund")) throw new Error("storage is down");
          return counter.fetch(url, init);
        },
      }),
    };
    const response = await paint({ ...baseEnv, QUOTA: quota }, ANA);
    expect(await errorOf(response)).toMatchObject({ code: "CONTENT_FLAGGED", retryable: false });
  });
  it("still uses up everyone's portraits when the refund is slow", async () => {
    aiRun.mockRejectedValue(
      new Error("4006: you have used up your daily free allocation of 10,000 neurons"),
    );
    const env = slowQuota(["refund"]);
    const { response, finish } = await paintSlowly(env);
    expect(await errorOf(response)).toMatchObject({ code: "SERVICE_LIMIT_REACHED" });
    await finish();
    expect(await quotaOf(BEN, env)).toMatchObject({ used: 0, left: 0 });
  });
});
