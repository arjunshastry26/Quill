/** In local storage while the list of pages is whole: the stamp of the characters it was made from. */
export const PAGES_READY = "charviz_pages_1";
/** In local storage while no tab is scanning. Kept this way round so a lost write only costs a wake-up. */
export const SCAN_OFF = "charviz_scan_off";
/** One entry per page, so that a page reads only its own. */
export const PAGE_PREFIX = "charviz_page:";

/** A login in the address (`https://name:password@host/`) is left out, because pages cannot see theirs. */
export function pageKey(url: string): string {
  return PAGE_PREFIX + url.split("#")[0]?.replace(/^(https?:\/\/)[^/?]*@/, "$1");
}

/**
 * Whether the background may have something for this page. Asking storage does not start the
 * background, which is asleep most of the time. Any doubt counts as yes.
 */
export async function backgroundNeeded(url: string): Promise<boolean> {
  try {
    const page = pageKey(url);
    const stored = await chrome.storage.local.get([PAGES_READY, SCAN_OFF, page]);
    return typeof stored[PAGES_READY] !== "string" || stored[SCAN_OFF] !== true || page in stored;
  } catch {
    return true;
  }
}
