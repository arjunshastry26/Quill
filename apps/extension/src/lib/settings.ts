import { ART_STYLES, DEFAULT_SETTINGS } from "@charviz/shared";
import type { Settings } from "@charviz/shared";
import { deriveNovelKey } from "./filter";

export const SETTINGS_KEY = "charviz_settings";

/** Fills gaps with defaults and discards values of the wrong type. Thresholds always come from the defaults. */
export function normalizeSettings(stored: unknown): Settings {
  const raw = (typeof stored === "object" && stored !== null ? stored : {}) as Partial<Settings>;
  const settings: Settings = { ...DEFAULT_SETTINGS };
  if (raw.artStyle && Object.hasOwn(ART_STYLES, raw.artStyle)) settings.artStyle = raw.artStyle;
  if (typeof raw.autoSave === "boolean") settings.autoSave = raw.autoSave;
  if (raw.theme === "light") settings.theme = "light";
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
    const settings = normalizeSettings({ ...(await getSettings()), ...patch });
    await chrome.storage.local.set({ [SETTINGS_KEY]: settings });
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
