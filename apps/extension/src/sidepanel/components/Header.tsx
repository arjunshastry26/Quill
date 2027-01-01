import { useState } from "react";
import { sendCommand } from "../hooks/useExtensionState";
import type { ExtensionState } from "../hooks/useExtensionState";
import { QuotaBar } from "./QuotaBar";

const TABS = ["Preview", "Codex", "Settings"] as const;
export type TabName = (typeof TABS)[number];

function NovelKeyEditor({ url, novelKey }: { url: string; novelKey: string }) {
  const [draft, setDraft] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  if (draft === null) {
    return (
      <button
        type="button"
        className="min-w-0 flex-1 truncate rounded-full border border-line bg-card px-3 py-1 text-left"
        title={`${novelKey} (click to rename)`}
        onClick={() => setDraft(novelKey)}
      >
        <span className="text-soft">Novel: </span>
        {novelKey}
      </button>
    );
  }
  return (
    <form
      className="flex min-w-0 flex-1 flex-wrap gap-1"
      onSubmit={(event) => {
        event.preventDefault();
        setFailed(false);
        sendCommand({ type: "RENAME_NOVEL", url, name: draft }).then(
          () => setDraft(null),
          () => setFailed(true),
        );
      }}
    >
      <input
        autoFocus
        aria-label="Novel name"
        className="field min-w-0 flex-1"
        value={draft}
        placeholder="Leave empty to detect it"
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          setDraft(null);
          setFailed(false);
        }}
      />
      <button type="submit" className="btn">
        Save
      </button>
      {failed && (
        <p role="alert" className="w-full text-danger">
          Could not save the name. Try again.
        </p>
      )}
    </form>
  );
}

export function Header(props: {
  state: ExtensionState;
  activeTab: TabName;
  onSelectTab(tab: TabName): void;
}) {
  const { tab, novelKey, snapshot, quota, command } = props.state;
  const stats = tab ? snapshot?.autoScan[tab.id] : undefined;
  const enabled = stats?.enabled ?? false;

  return (
    <header className="sticky top-0 z-10 border-b border-line bg-page px-3 pt-3">
      <div className="flex items-center justify-between gap-2">
        <h1 className="text-base font-bold">
          Char<span className="text-gold">Viz</span>
        </h1>
        <div className="flex items-center gap-2">
          {stats && (
            <span className="text-xs text-soft tabular-nums">
              {stats.scanned} {stats.scanned === 1 ? "paragraph" : "paragraphs"} checked
            </span>
          )}
          <button
            type="button"
            role="switch"
            aria-checked={enabled}
            disabled={!tab}
            title="Checks each paragraph you read on this tab"
            className={enabled ? "btn-gold" : "btn"}
            onClick={() =>
              tab &&
              void command({
                type: "TOGGLE_AUTOSCAN",
                tabId: tab.id,
                enabled: !enabled,
              })
            }
          >
            Auto-Scan {enabled ? "on" : "off"}
          </button>
        </div>
      </div>
      <div className="mt-2 flex">
        {tab ? (
          <NovelKeyEditor key={tab.url} url={tab.url} novelKey={novelKey} />
        ) : (
          <p className="py-1 text-soft">Open a novel chapter to begin.</p>
        )}
      </div>
      {quota && <QuotaBar quota={quota} />}
      <nav className="mt-2 flex gap-4" aria-label="Sections">
        {TABS.map((name) => (
          <button
            key={name}
            type="button"
            aria-current={props.activeTab === name ? "page" : undefined}
            className={`border-b-2 pb-2 font-medium ${
              props.activeTab === name
                ? "border-gold text-ink"
                : "border-transparent text-soft"
            }`}
            onClick={() => props.onSelectTab(name)}
          >
            {name === "Codex" ? "Bookmarks" : name}
          </button>
        ))}
      </nav>
    </header>
  );
}
