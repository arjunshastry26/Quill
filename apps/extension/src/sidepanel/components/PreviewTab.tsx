import { SAMPLE_PASSAGE, TRAIT_KEYS } from "@charviz/shared";
import type {
  CharacterTraits,
  PipelineResult,
  PipelineState,
  PipelineStep,
  StepStatus,
} from "@charviz/shared";
import { useEffect, useRef, useState } from "react";
import type { ExtensionState } from "../hooks/useExtensionState";

const STEPS: { id: PipelineStep; label: string }[] = [
  { id: "filter", label: "Filter" },
  { id: "gate", label: "Prism Gate" },
  { id: "embed", label: "Embed & Match" },
  { id: "extract", label: "Extract Traits" },
  { id: "render", label: "Render" },
];

const STEP_STYLE: Record<StepStatus, string> = {
  pending: "border-line text-soft",
  running: "border-gold text-gold motion-safe:animate-pulse",
  done: "border-line bg-raised text-ink",
  bypassed: "border-dashed border-line text-soft",
  skipped: "border-gold text-gold",
  error: "border-danger text-danger",
};

const STEP_MARK: Record<StepStatus, string> = {
  pending: "",
  running: "…",
  done: " ✓",
  bypassed: " (not needed)",
  skipped: " stopped",
  error: " failed",
};

function StepTracker({ steps }: { steps: PipelineState["steps"] }) {
  return (
    <ol className="flex flex-wrap gap-1.5" aria-label="Progress">
      {STEPS.map(({ id, label }) => (
        <li key={id} className={`rounded-full border px-2 py-0.5 text-xs ${STEP_STYLE[steps[id]]}`}>
          {label}
          {STEP_MARK[steps[id]]}
        </li>
      ))}
    </ol>
  );
}

interface Draft {
  name: string;
  traits: CharacterTraits;
  imagePrompt: string;
  useReference: boolean;
}

function toDraft(result: PipelineResult): Draft {
  return {
    name: result.name,
    traits: result.traits,
    imagePrompt: result.imagePrompt,
    useReference: result.mode === "update",
  };
}

function ResultCard({ run, state }: { run: PipelineState; state: ExtensionState }) {
  const result = run.result as PipelineResult;
  const { runId } = run;
  const { command } = state;
  const [draft, setDraft] = useState(() => toDraft(result));
  const [copied, setCopied] = useState(false);
  const busy = run.status === "running";

  // Take over the stored values after a render or save, but keep edits made in the meantime.
  const synced = useRef(result);
  useEffect(() => {
    const before = toDraft(synced.current);
    synced.current = result;
    const after = toDraft(result);
    setDraft((edits) => ({
      name: edits.name === before.name ? after.name : edits.name,
      traits: Object.fromEntries(
        TRAIT_KEYS.map((key) => [
          key,
          edits.traits[key] === before.traits[key] ? after.traits[key] : edits.traits[key],
        ]),
      ) as unknown as CharacterTraits,
      imagePrompt: edits.imagePrompt === before.imagePrompt ? after.imagePrompt : edits.imagePrompt,
      useReference: edits.useReference,
    }));
  }, [result]);

  const edited =
    draft.name !== result.name || TRAIT_KEYS.some((key) => draft.traits[key] !== result.traits[key]);
  const saved = result.savedCharacterId !== null && result.savedSeed === result.seed && !edited;
  const updatesExisting = result.mode === "update" || result.savedCharacterId !== null;

  const copyPrompt = async () => {
    await navigator.clipboard.writeText(draft.imagePrompt);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <article className="panel space-y-3">
      <div className="flex aspect-square items-center justify-center overflow-hidden rounded-md bg-raised">
        {result.imageDataUrl ? (
          <img
            src={result.imageDataUrl}
            alt={`Portrait of ${result.name}`}
            className={`size-full object-cover ${busy ? "opacity-40" : ""}`}
          />
        ) : (
          <p className="text-soft">{busy ? "Painting the portrait…" : "No portrait yet"}</p>
        )}
      </div>

      <div className="space-y-1">
        <span className="inline-block rounded-full border border-gold px-2 py-0.5 text-xs text-gold">
          {result.mode === "update" ? `Updating: ${result.matchedName}` : "New Character"}
        </span>
        <input
          aria-label="Character name"
          className="field text-base font-semibold"
          value={draft.name}
          onChange={(event) => setDraft({ ...draft, name: event.target.value })}
        />
      </div>

      <div className="grid grid-cols-2 gap-2">
        {TRAIT_KEYS.map((key) => (
          <label key={key} className="block">
            <span className="text-xs text-soft capitalize">{key}</span>
            <textarea
              rows={2}
              className="field resize-y"
              value={draft.traits[key]}
              onChange={(event) =>
                setDraft({ ...draft, traits: { ...draft.traits, [key]: event.target.value } })
              }
            />
          </label>
        ))}
      </div>

      <div className="grid grid-cols-2 gap-2">
        <button
          type="button"
          className="btn-gold"
          disabled={busy || saved || !result.imageDataUrl}
          onClick={() =>
            void command({ type: "SAVE_RESULT", runId, name: draft.name, traits: draft.traits })
          }
        >
          {saved ? "Saved to Codex" : updatesExisting ? "Update Codex" : "Bookmark"}
        </button>
        <button
          type="button"
          className="btn"
          disabled={busy}
          onClick={() => void command({ type: "REGENERATE", runId, ...draft })}
        >
          Regenerate
        </button>
        <button
          type="button"
          className="btn"
          disabled={busy}
          title="Use this if CharViz matched the wrong character"
          onClick={() => void command({ type: "FORCE_NEW", runId })}
        >
          Force New Character
        </button>
        <button type="button" className="btn" onClick={() => void copyPrompt()}>
          {copied ? "Copied" : "Copy Prompt"}
        </button>
      </div>

      <details open={run.status === "error"}>
        <summary className="cursor-pointer text-soft">Image prompt</summary>
        <textarea
          aria-label="Image prompt"
          rows={5}
          maxLength={1500}
          className="field mt-2"
          value={draft.imagePrompt}
          onChange={(event) => setDraft({ ...draft, imagePrompt: event.target.value })}
        />
        {result.matchedCharacterId && (
          <label className="mt-1 flex items-center gap-2">
            <input
              type="checkbox"
              checked={draft.useReference}
              onChange={(event) => setDraft({ ...draft, useReference: event.target.checked })}
            />
            Use {result.matchedName}’s saved portrait as reference
          </label>
        )}
      </details>
      <details>
        <summary className="cursor-pointer text-soft">
          Original passage{run.input.chapter && ` · ${run.input.chapter}`}
        </summary>
        <blockquote className="mt-2 border-l-2 border-line pl-3">{run.input.text}</blockquote>
      </details>
    </article>
  );
}

function EmptyState({ state, onOpenSettings }: { state: ExtensionState; onOpenSettings(): void }) {
  const configured = state.settings.proxyUrl !== "";
  return (
    <div className="panel space-y-3 text-center">
      <h2 className="text-base font-semibold">Highlight a character description</h2>
      <p className="text-soft">
        Select a passage in your novel and press Visualize, or turn on Auto-Scan to check paragraphs
        as you read.
      </p>
      {configured ? (
        <button
          type="button"
          className="btn-gold"
          onClick={() =>
            void state.command({
              type: "RUN_TEXT",
              input: {
                text: SAMPLE_PASSAGE,
                context: "",
                url: "",
                chapter: "Sample",
                novelKey: "charviz-sample",
                mode: "manual",
              },
            })
          }
        >
          Test with Ethan sample
        </button>
      ) : (
        <>
          <p>Enter your Worker proxy URL before the first portrait.</p>
          <button type="button" className="btn-gold" onClick={onOpenSettings}>
            Open Settings
          </button>
        </>
      )}
    </div>
  );
}

export function PreviewTab(props: {
  state: ExtensionState;
  onOpenCharacter(id: string): void;
  onOpenSettings(): void;
}) {
  const { snapshot, command } = props.state;
  if (!snapshot) return <p className="text-soft">Loading…</p>;
  const { current: run, history, pinnedReference } = snapshot;
  const skipCharacterId = run?.skip?.characterId;

  return (
    <div className="space-y-3">
      {pinnedReference && (
        <div className="panel flex items-center gap-2 border-gold">
          <p className="flex-1">Your next highlight will edit {pinnedReference.name}’s portrait.</p>
          <button
            type="button"
            className="btn"
            onClick={() => void command({ type: "SET_REFERENCE", characterId: null })}
          >
            Cancel
          </button>
        </div>
      )}

      {run && <StepTracker steps={run.steps} />}

      {run?.status === "skipped" && run.skip && (
        <div className="panel space-y-3">
          <h2 className="font-semibold">No new portrait</h2>
          <p>{run.skip.message}.</p>
          <blockquote className="border-l-2 border-line pl-3 text-soft">{run.input.text}</blockquote>
          <div className="flex flex-wrap gap-2">
            {skipCharacterId && (
              <button
                type="button"
                className="btn"
                onClick={() => props.onOpenCharacter(skipCharacterId)}
              >
                Show character
              </button>
            )}
            {run.skip.canOverride && (
              <button
                type="button"
                className="btn-gold"
                onClick={() => void command({ type: "VISUALIZE_ANYWAY", runId: run.runId })}
              >
                Visualize Anyway
              </button>
            )}
          </div>
        </div>
      )}

      {run?.status === "error" && run.error && (
        <div role="alert" className="panel space-y-3 border-danger">
          <h2 className="font-semibold text-danger">Could not finish this portrait</h2>
          <p>{run.error.message}</p>
          <div className="flex flex-wrap gap-2">
            {!run.result && (
              <button
                type="button"
                className="btn-gold"
                onClick={() => void command({ type: "VISUALIZE_ANYWAY", runId: run.runId })}
              >
                Try again
              </button>
            )}
            {/^(PROXY_|UNAUTHORIZED)/.test(run.error.code) && (
              <button type="button" className="btn" onClick={props.onOpenSettings}>
                Open Settings
              </button>
            )}
          </div>
        </div>
      )}

      {run?.result && <ResultCard key={run.runId} run={run} state={props.state} />}

      {run && run.status !== "running" && run.input.mode === "manual" && (
        <button
          type="button"
          className="text-soft underline"
          onClick={() => void command({ type: "SIMULATE_AUTOSCAN", runId: run.runId })}
        >
          Check how Auto-Scan would treat this passage
        </button>
      )}

      {history.length > 0 && (
        <section>
          <h2 className="mb-1 text-soft">Not saved yet</h2>
          <ul className="flex flex-wrap gap-2">
            {history.map((entry) => (
              <li key={entry.runId}>
                <button
                  type="button"
                  title={entry.result?.name}
                  onClick={() => void command({ type: "RESTORE_RUN", runId: entry.runId })}
                >
                  <img
                    src={entry.result?.imageDataUrl ?? ""}
                    alt={entry.result?.name ?? "Unsaved portrait"}
                    className="size-14 rounded-md border border-line object-cover"
                  />
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      {!run && <EmptyState state={props.state} onOpenSettings={props.onOpenSettings} />}
    </div>
  );
}
