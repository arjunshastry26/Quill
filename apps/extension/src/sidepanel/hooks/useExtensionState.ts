import { DEFAULT_SETTINGS, PANEL_PORT } from "@charviz/shared";
import type {
  ExtensionSnapshot,
  MessageReply,
  PanelMessage,
  PortraitQuota,
  PortMessage,
  Settings,
} from "@charviz/shared";
import { useCallback, useEffect, useState } from "react";
import { createApiClient } from "../../lib/apiClient";
import { getClientId } from "../../lib/clientId";
import { resolveNovelKey } from "../../lib/filter";
import { SETTINGS_KEY, getSettings, updateSettings } from "../../lib/settings";

export interface ActiveTab {
  id: number;
  url: string;
}

export interface ExtensionState {
  snapshot: ExtensionSnapshot | null;
  settings: Settings;
  /** Null until it has loaded. */
  quota: PortraitQuota | null;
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

function useSettings(): Settings {
  const [settings, setSettings] = useState(DEFAULT_SETTINGS);
  useEffect(() => {
    const refresh = () => void getSettings().then(setSettings).catch(console.error);
    const onChanged = (changes: Record<string, unknown>) => {
      if (SETTINGS_KEY in changes) refresh();
    };
    refresh();
    chrome.storage.local.onChanged.addListener(onChanged);
    return () => chrome.storage.local.onChanged.removeListener(onChanged);
  }, []);
  return settings;
}

const QUOTA_REFRESH_MS = 5 * 60_000;

async function loadQuota(): Promise<PortraitQuota> {
  return createApiClient({ ...(await getSettings()), clientId: await getClientId() }).quota();
}

/** Today's portraits. Loads again whenever `trigger` changes, every five minutes and at the reset. */
function useQuota(trigger: string): PortraitQuota | null {
  const [quota, setQuota] = useState<PortraitQuota | null>(null);
  useEffect(() => {
    let timer = 0;
    let closed = false;
    const load = async () => {
      let wait = QUOTA_REFRESH_MS;
      try {
        const next = await loadQuota();
        if (closed) return;
        setQuota(next);
        wait = Math.min(wait, Math.max(1_000, next.resetsAt - Date.now() + 1_000));
      } catch {
        // Offline, or a Worker without limits. The bar is only information, so nothing else stops.
      }
      if (!closed) timer = window.setTimeout(() => void load(), wait);
    };
    void load();
    return () => {
      closed = true;
      clearTimeout(timer);
    };
  }, [trigger]);
  return quota;
}

function useActiveTab(): ActiveTab | null {
  const [tab, setTab] = useState<ActiveTab | null>(null);
  useEffect(() => {
    const refresh = () => {
      chrome.tabs
        .query({ active: true, currentWindow: true })
        .then(([active]) => {
          const isWeb = /^https?:/.test(active?.url ?? "");
          const next =
            active?.id !== undefined && isWeb ? { id: active.id, url: active.url ?? "" } : null;
          // The same page keeps the same object, so events from other tabs do not re-render the panel.
          setTab((old) => (old && next && old.id === next.id && old.url === next.url ? old : next));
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
  const settings = useSettings();
  const run = snapshot?.current;
  const quota = useQuota(`${run?.runId}:${run?.status}`);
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
    quota,
    tab,
    novelKey: tab ? resolveNovelKey(tab.url, settings.novelOverrides) : "",
    notice,
    dismissNotice,
    command,
    saveSettings,
  };
}
