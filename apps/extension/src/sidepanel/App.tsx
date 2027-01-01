import { useCallback, useEffect, useRef, useState } from "react";
import { CodexTab } from "./components/CodexTab";
import { Header } from "./components/Header";
import type { TabName } from "./components/Header";
import { PreviewTab } from "./components/PreviewTab";
import { SettingsTab } from "./components/SettingsTab";
import { useExtensionState } from "./hooks/useExtensionState";

export function App() {
  const state = useExtensionState();
  const { snapshot, settings, command } = state;
  const [activeTab, setActiveTab] = useState<TabName>("Preview");
  const [openCharacterId, setOpenCharacterId] = useState<string | null>(null);

  useEffect(() => {
    document.documentElement.dataset.theme = settings.theme;
  }, [settings.theme]);

  const focusId = snapshot?.focusCharacterId ?? null;
  useEffect(() => {
    if (!focusId) return;
    setOpenCharacterId(focusId);
    setActiveTab("Codex");
    void command({ type: "CONSUME_FOCUS" });
  }, [focusId, command]);

  // A new manual run brings the preview forward. Auto-Scan runs never interrupt.
  const current = snapshot?.current;
  const lastRunId = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!current || current.runId === lastRunId.current) return;
    lastRunId.current = current.runId;
    if (current.input.mode === "manual" && !focusId) setActiveTab("Preview");
  }, [current, focusId]);

  const showPreview = useCallback(() => setActiveTab("Preview"), []);
  const openCharacter = (id: string) => {
    setOpenCharacterId(id);
    setActiveTab("Codex");
  };

  return (
    <div className="mx-auto flex min-h-screen max-w-[560px] flex-col">
      <Header state={state} activeTab={activeTab} onSelectTab={setActiveTab} />
      {state.notice && (
        <div role="alert" className="panel mx-3 mt-3 flex items-start gap-2 border-danger">
          <p className="flex-1">{state.notice}</p>
          <button type="button" className="text-soft underline" onClick={state.dismissNotice}>
            Dismiss
          </button>
        </div>
      )}
      <main className="flex-1 p-3">
        {activeTab === "Preview" && (
          <PreviewTab
            state={state}
            onOpenCharacter={openCharacter}
          />
        )}
        {activeTab === "Codex" && (
          <CodexTab
            revision={snapshot?.codexRevision}
            novelKey={state.novelKey}
            command={command}
            openId={openCharacterId}
            onOpen={setOpenCharacterId}
            onUseReference={showPreview}
          />
        )}
        {activeTab === "Settings" && <SettingsTab state={state} />}
      </main>
    </div>
  );
}
