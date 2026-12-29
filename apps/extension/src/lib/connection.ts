import { createApiClient } from "./apiClient";
import type { CharvizApi } from "./apiClient";

const CLIENT_KEY = "charviz_client";

/** A random id for this install, used only to count its daily portraits. */
async function clientId(): Promise<string> {
  // The panel and the background may both ask first, so only one of them creates it.
  return await navigator.locks.request(CLIENT_KEY, async () => {
    const stored = (await chrome.storage.local.get(CLIENT_KEY))[CLIENT_KEY];
    if (typeof stored === "string") return stored;
    const created = crypto.randomUUID();
    await chrome.storage.local.set({ [CLIENT_KEY]: created });
    return created;
  });
}

/** Connects to the Worker this build was made for. */
export async function connect(): Promise<CharvizApi> {
  return createApiClient({
    proxyUrl: import.meta.env.VITE_PROXY_URL,
    proxyToken: import.meta.env.VITE_PROXY_TOKEN ?? "",
    clientId: await clientId(),
  });
}
