const CLIENT_KEY = "charviz_client";

/** A random id for this install, used only to count its daily portraits. */
export async function getClientId(): Promise<string> {
  // The panel and the background may both ask first, so only one of them creates it.
  return await navigator.locks.request(CLIENT_KEY, async () => {
    const stored = (await chrome.storage.local.get(CLIENT_KEY))[CLIENT_KEY];
    if (typeof stored === "string") return stored;
    const created = crypto.randomUUID();
    await chrome.storage.local.set({ [CLIENT_KEY]: created });
    return created;
  });
}
