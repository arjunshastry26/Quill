import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SETTINGS_KEY, getSettings, updateSettings } from "../apps/extension/src/lib/settings";

let stored: Record<string, unknown>;

function buildWith(url: string, token: string) {
  vi.stubEnv("VITE_PROXY_URL", url);
  vi.stubEnv("VITE_PROXY_TOKEN", token);
}

beforeEach(() => {
  stored = {};
  vi.stubGlobal("chrome", {
    storage: {
      local: {
        get: async () => structuredClone(stored),
        set: async (items: object) => void Object.assign(stored, structuredClone(items)),
      },
    },
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("updateSettings", () => {
  it("lets a later build change the proxy after a setting was saved", async () => {
    buildWith("http://localhost:8787", "old");
    await updateSettings({ theme: "light" });
    await updateSettings({ autoSave: true });
    buildWith("https://deployed.test", "new");
    expect(await getSettings()).toMatchObject({
      proxyUrl: "https://deployed.test",
      proxyToken: "new",
      theme: "light",
      autoSave: true,
    });
  });
  it("keeps an address saved by an earlier version", async () => {
    stored = { [SETTINGS_KEY]: { proxyUrl: "https://mine.test", proxyToken: "mine" } };
    buildWith("https://deployed.test", "new");
    await updateSettings({ theme: "light" });
    expect(await getSettings()).toMatchObject({
      proxyUrl: "https://mine.test",
      proxyToken: "mine",
    });
  });
  it("moves readers off the retired Worker, and does not save its successor", async () => {
    const retired = "https://charviz-proxy.pidapa-indira.workers.dev";
    stored = { [SETTINGS_KEY]: { proxyUrl: retired, proxyToken: "", theme: "light" } };
    buildWith("https://deployed.test", "");
    expect(await getSettings()).toMatchObject({ proxyUrl: "https://deployed.test", theme: "light" });
    await updateSettings({ autoSave: true });
    expect(stored[SETTINGS_KEY]).not.toHaveProperty("proxyUrl");
    buildWith("https://next.test", "");
    expect(await getSettings()).toMatchObject({ proxyUrl: "https://next.test", autoSave: true });
  });
});
