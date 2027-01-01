import type { CharacterRecord } from "@charviz/shared";

export const CODEX_COLUMNS = 2;
/** How far above and below the viewport cards are kept ready, in px. */
export const CODEX_OVERSCAN = 600;

export interface RowWindow {
  from: number;
  to: number;
}

export interface SearchableCharacter {
  character: CharacterRecord;
  text: string;
}

/** Reuses the objects of records that did not change, so their cards and portraits stay as they are. */
export function keepUnchanged<
  T extends { id: string; updatedAt: number; novelKey?: string },
>(
  previous: T[] | null,
  next: T[],
): T[] {
  const known = new Map(previous?.map((item) => [item.id, item]));
  return next.map((item) => {
    const same = known.get(item.id);
    // Renaming a novel is not an update of its characters.
    return same?.updatedAt === item.updatedAt && same.novelKey === item.novelKey ? same : item;
  });
}

/** Computes the half-open row range `[from, to)` to mount for a fixed-height grid. */
export function computeRowWindow(
  rows: number,
  listTop: number,
  viewportHeight: number,
  rowHeight: number,
  overscan = CODEX_OVERSCAN,
): RowWindow {
  if (rows <= 0) return { from: 0, to: 0 };
  const safeHeight = Math.max(1, rowHeight);
  const from = Math.min(
    Math.max(0, Math.floor((-listTop - overscan) / safeHeight)),
    rows - 1,
  );
  const to = Math.min(
    rows,
    Math.max(from + 1, Math.ceil((viewportHeight - listTop + overscan) / safeHeight)),
  );
  return { from, to };
}

/**
 * The rows to mount, in order. Besides the window these are the first and last row, where Tab enters
 * the list, and the focused row with its neighbours, so Tab always has a next card to go to.
 */
export function rowsToMount(rows: number, view: RowWindow, focusedRow: number | null): number[] {
  const wanted = new Set([0, rows - 1]);
  for (let row = view.from; row < view.to; row++) wanted.add(row);
  if (focusedRow !== null) {
    for (let row = focusedRow - 1; row <= focusedRow + 1; row++) wanted.add(row);
  }
  return [...wanted].filter((row) => row >= 0 && row < rows).sort((a, b) => a - b);
}

/** Where the list is on screen. `line` is the bottom edge of the header that covers the page. */
export interface ListPosition {
  listTop: number;
  line: number;
  rowHeight: number;
  scrollY: number;
}

/** The reader's place: how many rows, with a fraction, have scrolled past the header. */
export interface ReadingPlace {
  rowsPast: number;
  rowHeight: number;
  /** Null while a new row height is measured but not drawn yet. */
  scrollY: number | null;
}

/**
 * Updates the reader's place, and says where the top of the list belongs. That only differs from
 * where it is when the row height changed: the same row then has to end up under the header.
 */
export function followPlace(
  old: ReadingPlace | null,
  now: ListPosition,
): { place: ReadingPlace; listTop: number } {
  const { listTop, line, rowHeight, scrollY } = now;
  // Until the new height is drawn the page is a mix of old and new, so nothing is read from it.
  if (old && (old.scrollY === null || Math.abs(old.rowHeight - rowHeight) > 0.05)) {
    return {
      place: { ...old, rowHeight, scrollY: null },
      listTop: old.rowsPast > 0 ? line - old.rowsPast * rowHeight : listTop,
    };
  }
  // Not scrolled since: keep the exact place, or rounding would move it a little on every resize.
  if (old?.scrollY != null && Math.abs(old.scrollY - scrollY) < 1) return { place: old, listTop };
  return {
    place: { rowsPast: Math.max(0, (line - listTop) / rowHeight), rowHeight, scrollY },
    listTop,
  };
}

export function normalizeSearch(query: string): string {
  return query.toLowerCase().split(/\s+/).filter(Boolean).join(" ");
}

export function indexCharacters(
  characters: CharacterRecord[],
  novel: string,
): SearchableCharacter[] {
  return characters
    .filter((character) => character.novelKey === novel)
    .map((character) => ({
      character,
      text: [character.name, ...Object.values(character.traits)].join(" ").toLowerCase(),
    }));
}

export function filterIndexed(
  entries: SearchableCharacter[],
  normalizedQuery: string,
): CharacterRecord[] {
  if (!normalizedQuery) return entries.map(({ character }) => character);
  const words = normalizedQuery.split(" ");
  return entries
    .filter(({ text }) => words.every((word) => text.includes(word)))
    .map(({ character }) => character);
}
