import { afterEach, describe, expect, it, vi } from "vitest";
import { createApiClient } from "../apps/extension/src/lib/apiClient";

const api = createApiClient({ proxyUrl: "https://proxy.test", proxyToken: "", clientId: "c" });

afterEach(() => vi.unstubAllGlobals());

describe("responses that are not JSON", () => {
  it.each([
    [502, true],
    [503, true],
    [404, false],
    [200, false],
  ])("treats HTTP %i as retryable: %s", async (status, retryable) => {
    vi.stubGlobal("fetch", async () => new Response("<html></html>", { status }));
    await expect(api.quota()).rejects.toMatchObject({ code: "PROXY_BAD_RESPONSE", retryable });
  });
});
