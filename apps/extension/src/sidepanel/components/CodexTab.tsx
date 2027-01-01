import { TRAIT_KEYS, UNSPECIFIED } from "@charviz/shared";
import type { CharacterRecord } from "@charviz/shared";
import { useEffect, useRef, useState } from "react";
import { getAllCharacters } from "../../db/charvizDb";
import { downloadBlob } from "../../lib/download";
import type { ExtensionState } from "../hooks/useExtensionState";
import { BlobImage } from "./BlobImage";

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

export function CodexTab(props: {
  state: ExtensionState;
  openId: string | null;
  onOpen(id: string | null): void;
  onUseReference(): void;
}) {
  const { snapshot, novelKey, command } = props.state;
  const [characters, setCharacters] = useState<CharacterRecord[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [chosenNovel, setChosenNovel] = useState<string | null>(null);
  const [query, setQuery] = useState("");

  const revision = snapshot?.codexRevision;
  useEffect(() => {
    getAllCharacters().then(
      (all) => {
        setCharacters(all);
        setFailed(false);
      },
      () => setFailed(true),
    );
  }, [revision]);

  if (failed) return <p role="alert">Could not open your bookmarks. Reopen this panel.</p>;
  if (!characters) return <p className="text-soft">Loading…</p>;

  const novels = [...new Set([novelKey, ...characters.map((entry) => entry.novelKey)])].filter(
    Boolean,
  );
  const novel = chosenNovel ?? (novelKey || novels[0] || "");
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const visible = characters.filter((character) => {
    if (character.novelKey !== novel) return false;
    const haystack = [character.name, ...Object.values(character.traits)].join(" ").toLowerCase();
    return words.every((word) => haystack.includes(word));
  });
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
          {words.length > 0
            ? "No character matches this search."
            : "No characters saved for this novel. Visualize one and press Bookmark."}
        </p>
      ) : (
        <ul className="grid grid-cols-2 gap-3">
          {visible.map((character) => (
            <li key={character.id}>
              <button
                type="button"
                className="size-full overflow-hidden rounded-lg border border-line bg-card text-left hover:border-gold"
                onClick={() => props.onOpen(character.id)}
              >
                <BlobImage
                  blob={character.imageBlob}
                  alt=""
                  className="aspect-square w-full object-cover"
                />
                <span className="block space-y-0.5 p-2">
                  <span className="block truncate font-semibold">{character.name}</span>
                  {character.chapter && (
                    <span className="block truncate text-xs text-gold">{character.chapter}</span>
                  )}
                  <span className="line-clamp-2 text-xs text-soft">
                    {knownTraits(character)
                      .map(([, value]) => value)
                      .join(", ")}
                  </span>
                </span>
              </button>
            </li>
          ))}
        </ul>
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
}
