import { ART_STYLES } from "@charviz/shared";
import type { ArtStyleId } from "@charviz/shared";
import type { ExtensionState } from "../hooks/useExtensionState";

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
    </section>
  );
}
