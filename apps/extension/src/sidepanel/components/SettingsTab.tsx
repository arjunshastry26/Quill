import { ART_STYLES, DAILY_FREE_NEURONS } from "@charviz/shared";
import type { ArtStyleId, SarvamUsage, Settings, Thresholds } from "@charviz/shared";
import { useState } from "react";
import type { ReactNode } from "react";
import { exportCodex, importCodex } from "../../db/portability";
import { createApiClient } from "../../lib/apiClient";
import { downloadBlob } from "../../lib/download";
import { estimateSarvamInr } from "../../lib/usage";
import { sendCommand } from "../hooks/useExtensionState";
import type { ExtensionState } from "../hooks/useExtensionState";

const THRESHOLDS: { key: keyof Thresholds; label: string; max: number; step: number }[] = [
  { key: "prismNoulMin", label: "Prism: visual description probability", max: 1, step: 0.01 },
  { key: "prismChoiceMin", label: "Prism: action probability", max: 1, step: 0.01 },
  { key: "prismRichnessMin", label: "Prism: richness score", max: 4, step: 0.1 },
  { key: "dedupSimThreshold", label: "Duplicate similarity", max: 1, step: 0.01 },
  { key: "matchSimThreshold", label: "Match similarity", max: 1, step: 0.01 },
];

/** A text input that saves when the reader leaves it or presses Enter. */
function SavedInput(props: {
  label: string;
  value: string;
  onSave(value: string): void;
  type?: "text" | "url" | "password";
  placeholder?: string;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft !== null && draft !== props.value) props.onSave(draft.trim());
    setDraft(null);
  };
  return (
    <label className="block">
      <span className="text-soft">{props.label}</span>
      <input
        type={props.type ?? "text"}
        className="field"
        autoComplete="off"
        spellCheck={false}
        placeholder={props.placeholder}
        value={draft ?? props.value}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") event.currentTarget.blur();
        }}
      />
    </label>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="panel space-y-3">
      <h2 className="font-semibold">{title}</h2>
      {children}
    </section>
  );
}

async function describeHealth(settings: Settings): Promise<string> {
  const health = await createApiClient(settings).health();
  if (!health.hasSarvamKey) return "Connected, but the Worker has no SARVAM_API_KEY secret.";
  if (!health.hasAI) return "Connected, but the Worker has no Workers AI binding.";
  if (health.authRequired && !settings.proxyToken) {
    return "Connected, but this Worker requires a proxy token. Enter it below.";
  }
  return "Connected. The Worker is ready.";
}

function UsageMeters({ neurons, sarvam }: { neurons: number; sarvam: SarvamUsage }) {
  const spend = estimateSarvamInr(sarvam);
  const count = (value: number) => value.toLocaleString("en-IN");
  const rupees = (value: number) => `₹${value.toFixed(value < 1 ? 4 : 2)}`;
  const rows = [
    ["Prism", `${count(sarvam.prismInputTokens)} in`, spend.prism],
    ["EmbeddingGemma 2", `${count(sarvam.embedInputTokens)} in`, spend.embed],
    [
      "Sarvam 105B",
      `${count(sarvam.chatInputTokens)} in, ${count(sarvam.chatCachedTokens)} cached, ${count(sarvam.chatOutputTokens)} out`,
      spend.chat,
    ],
  ] as const;
  return (
    <Section title="Usage">
      <div>
        <div className="flex justify-between gap-2">
          <span>Cloudflare Workers AI today (UTC)</span>
          <span className="tabular-nums">
            {count(Math.round(neurons))} / {count(DAILY_FREE_NEURONS)} Neurons
          </span>
        </div>
        <progress
          aria-label="Neurons used today"
          className="mt-1 h-2 w-full accent-gold"
          max={DAILY_FREE_NEURONS}
          value={Math.min(neurons, DAILY_FREE_NEURONS)}
        />
        <p className="text-xs text-soft">Estimated by this extension. Resets at 00:00 UTC.</p>
      </div>
      <div>
        <div className="flex justify-between gap-2">
          <span>Sarvam AI estimated spend</span>
          <span className="font-semibold tabular-nums">{rupees(spend.total)}</span>
        </div>
        <ul className="mt-1 space-y-1 text-xs text-soft">
          {rows.map(([name, tokens, cost]) => (
            <li key={name} className="flex justify-between gap-3">
              <span>
                {name}: {tokens}
              </span>
              <span className="tabular-nums">{rupees(cost)}</span>
            </li>
          ))}
        </ul>
        <p className="mt-1 text-xs text-soft">
          An estimate at introductory 2026 rates, excluding GST. Your Sarvam bill is authoritative.
        </p>
      </div>
    </Section>
  );
}

export function SettingsTab({ state }: { state: ExtensionState }) {
  const { settings, usage, novelKey, saveSettings } = state;
  const [busy, setBusy] = useState(false);
  const [connection, setConnection] = useState("");
  const [dataMessage, setDataMessage] = useState("");

  const perform = async (task: () => Promise<string>, show: (message: string) => void) => {
    setBusy(true);
    show("");
    try {
      show(await task());
    } catch (error) {
      show(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const exportFile = async () => {
    const json = await exportCodex();
    const day = new Date().toISOString().slice(0, 10);
    downloadBlob(new Blob([json], { type: "application/json" }), `charviz-codex-${day}.json`);
    return "Codex exported.";
  };
  const importFile = async (file: File) => {
    const summary = await importCodex(await file.text());
    await sendCommand({ type: "CODEX_CHANGED" });
    const notes = [`Imported ${summary.imported}`];
    if (summary.unchanged > 0) notes.push(`${summary.unchanged} already up to date`);
    if (summary.invalid > 0) notes.push(`${summary.invalid} unreadable`);
    return `${notes.join(", ")}.`;
  };

  return (
    <div className="space-y-3">
      <Section title="Worker proxy">
        <SavedInput
          label="Worker proxy URL"
          type="url"
          placeholder="http://localhost:8787"
          value={settings.proxyUrl}
          onSave={(proxyUrl) => saveSettings({ proxyUrl })}
        />
        <SavedInput
          label="Proxy token (optional)"
          type="password"
          value={settings.proxyToken}
          onSave={(proxyToken) => saveSettings({ proxyToken })}
        />
        <button
          type="button"
          className="btn"
          disabled={busy}
          onClick={() => void perform(() => describeHealth(settings), setConnection)}
        >
          Test Connection
        </button>
        <p role="status">{connection}</p>
      </Section>

      <Section title="Portraits">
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
          Save every portrait to the Codex automatically
        </label>
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={settings.theme === "light"}
            onChange={(event) => saveSettings({ theme: event.target.checked ? "light" : "dark" })}
          />
          Light theme
        </label>
        <details>
          <summary className="cursor-pointer text-soft">Thresholds</summary>
          <div className="mt-2 space-y-2">
            {THRESHOLDS.map(({ key, label, max, step }) => (
              <label key={key} className="block">
                <span className="flex justify-between">
                  <span>{label}</span>
                  <span className="tabular-nums">{settings[key].toFixed(2)}</span>
                </span>
                <input
                  type="range"
                  className="w-full accent-gold"
                  min={0}
                  max={max}
                  step={step}
                  value={settings[key]}
                  onChange={(event) => saveSettings({ [key]: Number(event.target.value) })}
                />
              </label>
            ))}
          </div>
        </details>
      </Section>

      <UsageMeters neurons={usage.neurons.used} sarvam={usage.sarvam} />

      <Section title="Data">
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className="btn"
            disabled={busy || !novelKey}
            title="Lets Auto-Scan check this novel's paragraphs again"
            onClick={() =>
              void perform(async () => {
                const removed = await sendCommand<number>({ type: "CLEAR_SEEN", novelKey });
                return `Cleared ${removed} scanned paragraphs for ${novelKey}.`;
              }, setDataMessage)
            }
          >
            Clear Seen-Paragraphs Cache
          </button>
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={() => void perform(exportFile, setDataMessage)}
          >
            Export Codex (JSON)
          </button>
          <label className="btn cursor-pointer focus-within:outline-2 focus-within:outline-gold">
            Import Codex (JSON)
            <input
              type="file"
              accept="application/json,.json"
              className="sr-only"
              disabled={busy}
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (file) void perform(() => importFile(file), setDataMessage);
              }}
            />
          </label>
        </div>
        <p role="status">{dataMessage}</p>
      </Section>
    </div>
  );
}
