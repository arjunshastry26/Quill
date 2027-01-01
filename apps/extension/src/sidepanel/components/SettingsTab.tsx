import { ART_STYLES } from "@charviz/shared";
import type { ArtStyleId } from "@charviz/shared";
import { useState } from "react";
import type { ExtensionState } from "../hooks/useExtensionState";

function ClearUnsaved({ command }: Pick<ExtensionState, "command">) {
  const [step, setStep] = useState<"idle" | "confirm" | "busy" | "done">("idle");
  const press = async () => {
    if (step === "busy") return;
    if (step !== "confirm") return setStep("confirm");
    setStep("busy");
    setStep((await command({ type: "CLEAR_UNSAVED" })) ? "done" : "idle");
  };
  return (
    <div className="space-y-2 border-t border-line pt-3">
      <p className="text-soft">
        CharViz keeps the last 30 portraits you did not bookmark, so coming back to a passage does not
        paint it again. Once cleared, those passages count toward your daily portraits again. Your
        bookmarks stay.
      </p>
      <button type="button" className="btn text-danger" onClick={() => void press()}>
        {step === "confirm" ? "Clear permanently?" : "Clear unsaved portraits"}
      </button>
      <p role="status">{step === "done" && "Unsaved portraits cleared."}</p>
    </div>
  );
}

export function SettingsTab({ state }: { state: ExtensionState }) {
  const { settings, saveSettings } = state;
  return (
    <section className="panel space-y-3">
      <label className="block">
        <span className="text-soft">Art style</span>
        <select
          className="field"
          value={settings.artStyle}
          onChange={(event) => saveSettings({ artStyle: event.target.value as ArtStyleId })}
        >
          {Object.entries(ART_STYLES).map(([id, style]) => (
            <option key={id} value={id}>
              {style.label}
            </option>
          ))}
        </select>
      </label>
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={settings.autoSave}
          onChange={(event) => saveSettings({ autoSave: event.target.checked })}
        />
        Save every portrait to Bookmarks automatically
      </label>
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={settings.theme === "light"}
          onChange={(event) => saveSettings({ theme: event.target.checked ? "light" : "dark" })}
        />
        Light theme
      </label>
      <ClearUnsaved command={state.command} />
    </section>
  );
}
