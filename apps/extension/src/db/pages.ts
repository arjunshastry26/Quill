import { PAGES_READY, PAGE_PREFIX, pageKey } from "../lib/pages";

/**
 * The list of pages that have characters, which lets every other page load without the background.
 * It may name a page too many but never one too few, or that page would silently lose its marks.
 */

/** Set in session storage when the list could not be stored, so that not every wake-up tries again. */
const BUILD_FAILED = "charviz_pages_failed";

/** Whether the list can be relied on. */
let complete: Promise<boolean> = Promise.resolve(false);
/** Whether this start of the background has already made the list. */
let made = false;
let changes: Promise<unknown> = Promise.resolve();

/** One change at a time, so that none overwrites another's entry. */
function inOrder<T>(job: () => Promise<T>): Promise<T> {
  const next = changes.then(job);
  changes = next.catch(() => undefined);
  return next;
}

async function idsOn(key: string): Promise<string[]> {
  return ((await chrome.storage.local.get(key))[key] as string[] | undefined) ?? [];
}

async function add(id: string, url: string): Promise<void> {
  const key = pageKey(url);
  const ids = await idsOn(key);
  if (!ids.includes(id)) await chrome.storage.local.set({ [key]: [...ids, id] });
}

async function drop(id: string, url: string): Promise<void> {
  const key = pageKey(url);
  const ids = (await idsOn(key)).filter((other) => other !== id);
  if (ids.length > 0) await chrome.storage.local.set({ [key]: ids });
  else await chrome.storage.local.remove(key);
}

/** Runs `write`, which adds, moves or deletes a character, and keeps the list in step with it. */
export function changeListed(
  character: { id: string; from: string | undefined; to: string | undefined },
  write: () => Promise<void>,
  stamp: () => Promise<string>,
): Promise<void> {
  const { id, from, to } = character;
  return inOrder(async () => {
    // Before the character, so that stopping in between leaves a page too many.
    if (to !== undefined && (await complete)) {
      await add(id, to).catch(async (error: unknown) => {
        console.error(error);
        complete = Promise.resolve(false);
        await chrome.storage.local.remove(PAGES_READY).catch(console.error);
      });
    }
    await write();
    if (!(await complete)) return;
    try {
      if (from !== undefined && (to === undefined || pageKey(from) !== pageKey(to))) {
        await drop(id, from);
      }
      await chrome.storage.local.set({ [PAGES_READY]: await stamp() });
    } catch (error) {
      // The old stamp no longer fits, so the list is made again when the background next starts.
      console.error(error);
    }
  });
}

/** The characters listed for a page, or null if the list cannot be relied on. */
export async function listedOn(url: string): Promise<string[] | null> {
  if (!(await complete)) return null;
  const ids = await idsOn(pageKey(url)).catch(() => null);
  return Array.isArray(ids) ? ids : null;
}

/**
 * Makes the list if it is missing or does not fit the characters, for instance because an older
 * version saved some in the meantime. After an update it is made again even if it seems to fit: an
 * older version can have swapped one character for another, which the stamp may not show.
 * Resolves to true if pages may have relied on a wrong list.
 */
export function checkPages(
  stamp: () => Promise<string>,
  sources: () => Promise<{ id: string; sourceUrl: string }[]>,
  updated = false,
): Promise<boolean> {
  const listStamp = chrome.storage.local.get(PAGES_READY).then((stored) => stored[PAGES_READY]);
  const fits = Promise.all([listStamp, stamp()]).then(([listed, actual]) => listed === actual);
  complete = fits.then((fit) => fit && !updated).catch(() => false);
  return inOrder(async () => {
    if ((await complete) || (updated && made)) return false;
    const wrong = (await listStamp) !== undefined;
    try {
      if (wrong) await chrome.storage.local.remove(PAGES_READY);
      if ((await chrome.storage.session.get(BUILD_FAILED))[BUILD_FAILED]) return wrong;
      const old = Object.keys(await chrome.storage.local.get(null));
      await chrome.storage.local.remove(old.filter((key) => key.startsWith(PAGE_PREFIX)));
      const lists: Record<string, string[]> = {};
      for (const { id, sourceUrl } of await sources()) (lists[pageKey(sourceUrl)] ??= []).push(id);
      await chrome.storage.local.set({ ...lists, [PAGES_READY]: await stamp() });
      complete = Promise.resolve(true);
      made = true;
    } catch (error) {
      console.error(error);
      await chrome.storage.session.set({ [BUILD_FAILED]: true }).catch(console.error);
    }
    return wrong;
  });
}
