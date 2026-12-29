import { DEFAULT_SETTINGS, PANEL_PORT } from "@charviz/shared";
import type {
  ExtensionSnapshot,
  MessageReply,
  PanelMessage,
  PortMessage,
  Settings,
  UsageTotals,
} from "@charviz/shared";
import { useCallback, useEffect, useState } from "react";
import { resolveNovelKey } from "../../lib/filter";
import { SETTINGS_KEY, normalizeSettings, updateSettings } from "../../lib/settings";
import { USAGE_KEY, currentUsage } from "../../lib/usage";

export interface ActiveTab {
  id: number;
  url: string;
}

export interface ExtensionState {
  snapshot: ExtensionSnapshot | null;
  settings: Settings;
  usage: UsageTotals;
  tab: ActiveTab | null;
  novelKey: string;
  /** The last command that failed, for the banner. */
  notice: string | null;
  dismissNotice(): void;
  /** Sends a command to the background. Resolves to false if it failed. */
  command(message: PanelMessage): Promise<boolean>;
  saveSettings(patch: Partial<Settings>): void;
}

export async function sendCommand<T>(message: PanelMessage): Promise<T> {
  const reply = (await chrome.runtime.sendMessage(message)) as MessageReply<T> | undefined;
  if (!reply) throw new Error("The extension background did not answer. Try again.");
  if (!reply.ok) throw new Error(reply.error);
  return reply.value;
}

function useSnapshot(): ExtensionSnapshot | null {
  const [snapshot, setSnapshot] = useState<ExtensionSnapshot | null>(null);
  useEffect(() => {
    let port: chrome.runtime.Port | null = null;
    let timer = 0;
    let closed = false;
    const connect = () => {
      port = chrome.runtime.connect({ name: PANEL_PORT });
      port.onMessage.addListener((message: PortMessage) => setSnapshot(message.snapshot));
      // Chrome closes the port when it suspends the background; reconnecting wakes it.
      port.onDisconnect.addListener(() => {
        if (!closed) timer = window.setTimeout(connect, 250);
      });
    };
    connect();
    return () => {
      closed = true;
      clearTimeout(timer);
      port?.disconnect();
    };
  }, []);
  return snapshot;
}

function useStored(): { settings: Settings; usage: UsageTotals } {
  const [settings, setSettings] = useState(DEFAULT_SETTINGS);
  const [usage, setUsage] = useState(() => currentUsage(undefined));
  useEffect(() => {
    const load = async () => {
      const stored = await chrome.storage.local.get([SETTINGS_KEY, USAGE_KEY]);
      setSettings(normalizeSettings(stored[SETTINGS_KEY]));
      setUsage(currentUsage(stored[USAGE_KEY]));
    };
    const refresh = () => void load().catch(console.error);
    refresh();
    chrome.storage.local.onChanged.addListener(refresh);
    // Catches the 00:00 UTC reset while the panel stays open.
    const timer = window.setInterval(refresh, 60_000);
    return () => {
      chrome.storage.local.onChanged.removeListener(refresh);
      clearInterval(timer);
    };
  }, []);
  return { settings, usage };
}

function useActiveTab(): ActiveTab | null {
  const [tab, setTab] = useState<ActiveTab | null>(null);
  useEffect(() => {
    const refresh = () => {
      chrome.tabs
        .query({ active: true, currentWindow: true })
        .then(([active]) => {
          const isWeb = /^https?:/.test(active?.url ?? "");
          setTab(active?.id !== undefined && isWeb ? { id: active.id, url: active.url ?? "" } : null);
        })
        .catch(console.error);
    };
    refresh();
    chrome.tabs.onActivated.addListener(refresh);
    chrome.tabs.onUpdated.addListener(refresh);
    return () => {
      chrome.tabs.onActivated.removeListener(refresh);
      chrome.tabs.onUpdated.removeListener(refresh);
    };
  }, []);
  return tab;
}

export function useExtensionState(): ExtensionState {
  const snapshot = useSnapshot();
  const { settings, usage } = useStored();
  const tab = useActiveTab();
  const [notice, setNotice] = useState<string | null>(null);

  const report = useCallback((error: unknown) => {
    setNotice(error instanceof Error ? error.message : String(error));
  }, []);
  const command = useCallback(
    async (message: PanelMessage) => {
      setNotice(null);
      try {
        await sendCommand(message);
        return true;
      } catch (error) {
        report(error);
        return false;
      }
    },
    [report],
  );
  const saveSettings = useCallback(
    (patch: Partial<Settings>) => void updateSettings(patch).catch(report),
    [report],
  );
  const dismissNotice = useCallback(() => setNotice(null), []);

  return {
    snapshot,
    settings,
    usage,
    tab,
    novelKey: tab ? resolveNovelKey(tab.url, settings.novelOverrides) : "",
    notice,
    dismissNotice,
    command,
    saveSettings,
  };
}
