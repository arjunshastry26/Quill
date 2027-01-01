import { TRAIT_KEYS, UNSPECIFIED } from "@charviz/shared";
import type { CharacterRecord } from "@charviz/shared";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { getAllCharacters } from "../../db/charvizDb";
import { downloadBlob } from "../../lib/download";
import type { ExtensionState } from "../hooks/useExtensionState";
import { BlobImage } from "./BlobImage";
import {
  CODEX_COLUMNS,
  computeRowWindow,
  filterIndexed,
  followPlace,
  indexCharacters,
  keepUnchanged,
  normalizeSearch,
  rowsToMount,
} from "./codexWindow";
import type { ReadingPlace } from "./codexWindow";

function knownTraits(character: CharacterRecord): [string, string][] {
  return TRAIT_KEYS.map((key): [string, string] => [key, character.traits[key].trim()]).filter(
    ([, value]) => value !== "" && value.toLowerCase() !== UNSPECIFIED,
  );
}

function CharacterModal(props: {
  character: CharacterRecord;
  onClose(): void;
  onUseReference(): void;
  onDelete(): void;
}) {
  const { character } = props;
  const dialog = useRef<HTMLDialogElement>(null);
  const [version, setVersion] = useState(0);
  const [confirming, setConfirming] = useState(false);
  const versions = [character.imageBlob, ...character.previousBlobs];
  const shown = versions[version] ?? character.imageBlob;

  useEffect(() => {
    dialog.current?.showModal();
  }, []);

  return (
    <dialog
      ref={dialog}
      aria-label={character.name}
      className="m-auto max-h-[94vh] w-[min(94vw,440px)] overflow-y-auto rounded-lg border border-line bg-card p-3 text-ink backdrop:bg-black/60"
      onClose={props.onClose}
      onClick={(event) => {
        if (event.target === dialog.current) dialog.current.close();
      }}
    >
      <div className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-lg font-semibold">{character.name}</h2>
          <button type="button" className="btn" onClick={() => dialog.current?.close()}>
            Close
          </button>
        </div>
        <BlobImage
          blob={shown}
          alt={`Portrait of ${character.name}`}
          className="aspect-square w-full rounded-md object-cover"
        />
        {versions.length > 1 && (
          <div className="flex gap-2" role="group" aria-label="Portrait history">
            {versions.map((_, index) => (
              <button
                key={index}
                type="button"
                aria-pressed={version === index}
                className={version === index ? "btn-gold" : "btn"}
                onClick={() => setVersion(index)}
              >
                {index === 0 ? "Now" : index === 1 ? "Before" : "Earlier"}
              </button>
            ))}
          </div>
        )}
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
          {knownTraits(character).map(([key, value]) => (
            <div key={key} className="contents">
              <dt className="text-soft capitalize">{key}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
        <blockquote className="border-l-2 border-line pl-3">{character.sourceQuote}</blockquote>
        <p className="text-soft">
          {character.chapter}
          {character.sourceUrl && (
            <>
              {character.chapter && " · "}
              <a href={character.sourceUrl} target="_blank" rel="noreferrer" className="underline">
                Open source page
              </a>
            </>
          )}
        </p>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className="btn"
            onClick={() =>
              downloadBlob(shown, `${character.name.replace(/[^\p{L}\p{N}]+/gu, "-")}.webp`)
            }
          >
            Download WebP
          </button>
          <button type="button" className="btn" onClick={props.onUseReference}>
            Use as Edit Reference
          </button>
          <button
            type="button"
            className="btn text-danger"
            onClick={() => (confirming ? props.onDelete() : setConfirming(true))}
          >
            {confirming ? "Delete permanently?" : "Delete"}
          </button>
        </div>
      </div>
    </dialog>
  );
}

/**
 * Four lines on every card, so that all rows have the same height. The room is counted in lines and
 * not in rem, because Chrome's minimum font size makes the letters larger but not a rem.
 */
export const Card = memo(function Card(props: {
  character: CharacterRecord;
  position: number;
  total: number;
  /** Height of the rows left out above this card. */
  space: number;
  onOpen(id: string): void;
  onFocus(id: string): void;
}) {
  const { character } = props;
  return (
    <li
      aria-posinset={props.position}
      aria-setsize={props.total}
      style={props.space ? { marginTop: props.space } : undefined}
    >
      <button
        type="button"
        className="size-full overflow-hidden rounded-lg border border-line bg-card text-left hover:border-gold"
        onClick={() => props.onOpen(character.id)}
        onFocus={() => props.onFocus(character.id)}
      >
        <BlobImage blob={character.imageBlob} alt="" className="aspect-square w-full object-cover" />
        <span className="block space-y-0.5 p-2">
          <span className="block min-h-[1lh] truncate font-semibold">{character.name}</span>
          {character.chapter && (
            <span className="block truncate text-xs text-gold">{character.chapter}</span>
          )}
          <span className="line-clamp-2 min-h-[2lh] text-xs text-soft">
            {knownTraits(character)
              .map(([, value]) => value)
              .join(", ")}
          </span>
          {!character.chapter && <span className="block h-[1lh] text-xs" />}
        </span>
      </button>
    </li>
  );
});

function headerBottom(): number {
  return document.querySelector("header")?.getBoundingClientRect().bottom ?? 0;
}

/** Mounts only the rows a reader can reach. Every row has the same height, so margins stand in for the rest. */
const CardGrid = memo(function CardGrid(props: {
  characters: CharacterRecord[];
  onOpen(id: string): void;
}) {
  const { characters } = props;
  const list = useRef<HTMLUListElement>(null);
  const place = useRef<ReadingPlace | null>(null);
  const [view, setView] = useState({ from: 0, to: 6, height: 0 });
  // Kept after focus moves on: a closing dialog gives focus back to this card.
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const rows = Math.ceil(characters.length / CODEX_COLUMNS);
  const firstId = characters[0]?.id;

  useLayoutEffect(() => {
    const element = list.current;
    const card = element?.querySelector("li");
    if (!element || !card) return;
    const measure = () => {
      const gap = parseFloat(getComputedStyle(element).rowGap) || 0;
      const next = followPlace(place.current, {
        listTop: element.getBoundingClientRect().top,
        line: headerBottom(),
        rowHeight: card.getBoundingClientRect().height + gap,
        scrollY: window.scrollY,
      });
      place.current = next.place;
      const height = next.place.rowHeight;
      const { from, to } = computeRowWindow(rows, next.listTop, window.innerHeight, height);
      setView((old) =>
        old.from === from && old.to === to && old.height === height ? old : { from, to, height },
      );
    };
    measure();
    window.addEventListener("scroll", measure, { passive: true });
    window.addEventListener("resize", measure);
    // A new text size changes the cards without a resize event. Draw at once, so nothing jumps.
    const resized = new ResizeObserver(() => flushSync(measure));
    resized.observe(card);
    return () => {
      window.removeEventListener("scroll", measure);
      window.removeEventListener("resize", measure);
      resized.disconnect();
    };
  }, [rows, firstId]);

  // Once the rows are drawn with their new height, scroll back to the reader's place.
  useLayoutEffect(() => {
    const element = list.current;
    const { current } = place;
    if (!element || !current || current.scrollY !== null) return;
    if (current.rowHeight !== view.height) return; // Changed again meanwhile: another draw follows.
    if (current.rowsPast > 0) {
      const wanted = headerBottom() - current.rowsPast * view.height;
      window.scrollBy(0, element.getBoundingClientRect().top - wanted);
    }
    place.current = { ...current, scrollY: window.scrollY };
  }, [view]);

  const focusedIndex = focusedId ? characters.findIndex(({ id }) => id === focusedId) : -1;
  const focusedRow = focusedIndex < 0 ? null : Math.floor(focusedIndex / CODEX_COLUMNS);
  const mounted = rowsToMount(rows, view, focusedRow);
  return (
    <ul ref={list} className="grid grid-cols-2 gap-3">
      {mounted.flatMap((row, index) => {
        const space = (row - (mounted[index - 1] ?? -1) - 1) * view.height;
        const first = row * CODEX_COLUMNS;
        return characters.slice(first, first + CODEX_COLUMNS).map((character, column) => (
          <Card
            key={character.id}
            character={character}
            position={first + column + 1}
            total={characters.length}
            space={space}
            onOpen={props.onOpen}
            onFocus={setFocusedId}
          />
        ));
      })}
    </ul>
  );
});

export const CodexTab = memo(function CodexTab(props: {
  revision: number | undefined;
  novelKey: string;
  command: ExtensionState["command"];
  openId: string | null;
  onOpen(id: string | null): void;
  onUseReference(): void;
}) {
  const { revision, novelKey, command } = props;
  const [characters, setCharacters] = useState<CharacterRecord[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [chosenNovel, setChosenNovel] = useState<string | null>(null);
  const [query, setQuery] = useState("");

  useEffect(() => {
    getAllCharacters().then(
      (all) => {
        setCharacters((old) => keepUnchanged(old, all));
        setFailed(false);
      },
      () => setFailed(true),
    );
  }, [revision]);

  const novels = useMemo(
    () =>
      [...new Set([novelKey, ...(characters ?? []).map((entry) => entry.novelKey)])].filter(Boolean),
    [characters, novelKey],
  );
  const novel = chosenNovel ?? (novelKey || novels[0] || "");
  const searchable = useMemo(
    () => indexCharacters(characters ?? [], novel),
    [characters, novel],
  );
  const search = normalizeSearch(query);
  const visible = useMemo(() => filterIndexed(searchable, search), [searchable, search]);

  if (failed) return <p role="alert">Could not open your bookmarks. Reopen this panel.</p>;
  if (!characters) return <p className="text-soft">Loading…</p>;

  const open = characters.find((character) => character.id === props.openId);
  // The chosen novel leaves the list with its last character, so go back to the default one.
  if (chosenNovel !== null && !novels.includes(chosenNovel)) setChosenNovel(null);

  return (
    <div className="space-y-3">
      <select
        aria-label="Novel"
        className="field"
        value={novel}
        onChange={(event) => setChosenNovel(event.target.value)}
      >
        {novels.length === 0 && <option value="">No novels yet</option>}
        {novels.map((key) => (
          <option key={key} value={key}>
            {key}
          </option>
        ))}
      </select>
      <input
        type="search"
        aria-label="Search characters"
        placeholder="Search by name or trait"
        className="field"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />
      {visible.length === 0 ? (
        <p className="panel text-center text-soft">
          {search
            ? "No character matches this search."
            : "No characters saved for this novel. Visualize one and press Bookmark."}
        </p>
      ) : (
        <CardGrid characters={visible} onOpen={props.onOpen} />
      )}
      {open && (
        <CharacterModal
          key={open.id}
          character={open}
          onClose={() => props.onOpen(null)}
          onUseReference={() => {
            void command({ type: "SET_REFERENCE", characterId: open.id });
            props.onOpen(null);
            props.onUseReference();
          }}
          onDelete={() => {
            void command({ type: "DELETE_CHARACTER", characterId: open.id });
            props.onOpen(null);
          }}
        />
      )}
    </div>
  );
});
