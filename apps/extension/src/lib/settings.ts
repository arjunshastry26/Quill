import { ART_STYLES, DEFAULT_SETTINGS } from "@charviz/shared";
import type { Settings, Thresholds } from "@charviz/shared";
import { deriveNovelKey } from "./filter";

export const SETTINGS_KEY = "charviz_settings";

const THRESHOLD_MAX: Record<keyof Thresholds, number> = {
  prismNoulMin: 1,
  prismChoiceMin: 1,
  prismRichnessMin: 4,
  dedupSimThreshold: 1,
  matchSimThreshold: 1,
};

/** Releases up to 1.4.1 used this Worker, and 1.3.0 saved its address with every setting. */
const RETIRED_PROXY_URL = "https://charviz-proxy.pidapa-indira.workers.dev";

/** The Worker address the reader's settings hold, or "" to use the one built in. */
function savedProxyUrl({ proxyUrl }: Partial<Settings>): string {
  const url = typeof proxyUrl === "string" ? proxyUrl.trim() : "";
  return url.replace(/\/+$/, "") === RETIRED_PROXY_URL ? "" : url;
}

/** Fills gaps with defaults and discards values of the wrong type or out of range. */
export function normalizeSettings(stored: unknown): Settings {
  const raw = (typeof stored === "object" && stored !== null ? stored : {}) as Partial<Settings>;
  const settings: Settings = { ...DEFAULT_SETTINGS };
  // An address saved by an earlier version still wins over the one built in.
  settings.proxyUrl = savedProxyUrl(raw) || (import.meta.env.VITE_PROXY_URL ?? settings.proxyUrl);
  if (typeof raw.proxyToken === "string") settings.proxyToken = raw.proxyToken.trim();
  settings.proxyToken ||= import.meta.env.VITE_PROXY_TOKEN ?? "";
  if (raw.artStyle && Object.hasOwn(ART_STYLES, raw.artStyle)) settings.artStyle = raw.artStyle;
  if (typeof raw.autoSave === "boolean") settings.autoSave = raw.autoSave;
  if (raw.theme === "light") settings.theme = "light";
  for (const key of Object.keys(THRESHOLD_MAX) as (keyof Thresholds)[]) {
    const value = raw[key];
    if (typeof value === "number" && value >= 0 && value <= THRESHOLD_MAX[key]) {
      settings[key] = value;
    }
  }
  settings.novelOverrides = { ...(raw.novelOverrides ?? {}) };
  return settings;
}

export async function getSettings(): Promise<Settings> {
  const stored = await chrome.storage.local.get(SETTINGS_KEY);
  return normalizeSettings(stored[SETTINGS_KEY]);
}

let writes: Promise<unknown> = Promise.resolve();

/** Applies a change. Calls are serialized so quick successive edits do not overwrite each other. */
export function updateSettings(patch: Partial<Settings>): Promise<Settings> {
  const next = writes.then(async () => {
    const raw = (await chrome.storage.local.get(SETTINGS_KEY))[SETTINGS_KEY];
    const prev = typeof raw === "object" && raw !== null ? (raw as Partial<Settings>) : {};
    const settings = normalizeSettings({ ...prev, ...patch });
    const toStore: Partial<Settings> = { ...settings };
    // Avoid persisting env-derived defaults so future rebuilds can update the proxy URL or token.
    if (!savedProxyUrl(prev) && !("proxyUrl" in patch)) {
      delete toStore.proxyUrl;
    }
    if (!(typeof prev.proxyToken === "string" && prev.proxyToken.trim()) && !("proxyToken" in patch)) {
      delete toStore.proxyToken;
    }
    await chrome.storage.local.set({ [SETTINGS_KEY]: toStore });
    return settings;
  });
  writes = next.catch(() => undefined);
  return next;
}

/** Renames the novel this page belongs to. An empty name restores the derived key. */
export async function setNovelOverride(url: string, name: string): Promise<Settings> {
  const derived = deriveNovelKey(url);
  const overrides = { ...(await getSettings()).novelOverrides };
  const trimmed = name.trim();
  if (!trimmed || trimmed === derived) delete overrides[derived];
  else overrides[derived] = trimmed;
  return updateSettings({ novelOverrides: overrides });
}
