import type { CharacterRecord } from "@charviz/shared";

export const CODEX_COLUMNS = 2;
export const CODEX_GAP = 12;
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
export function keepUnchanged<T extends { id: string; updatedAt: number }>(
  previous: T[] | null,
  next: T[],
): T[] {
  const known = new Map(previous?.map((item) => [item.id, item]));
  return next.map((item) => {
    const same = known.get(item.id);
    return same?.updatedAt === item.updatedAt ? same : item;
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
