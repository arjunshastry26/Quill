import { SARVAM_INR_PER_MILLION } from "@charviz/shared";
import type { ChatUsage, SarvamUsage, UsageTotals } from "@charviz/shared";

export const USAGE_KEY = "charviz_usage";

export interface UsageDelta {
  neurons?: number;
  prismInputTokens?: number;
  embedInputTokens?: number;
  chat?: ChatUsage;
}

export function utcDay(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}

const EMPTY_SARVAM: SarvamUsage = {
  prismInputTokens: 0,
  embedInputTokens: 0,
  chatInputTokens: 0,
  chatCachedTokens: 0,
  chatOutputTokens: 0,
};

/** Loads stored totals, starting a new Neuron count when the UTC day has changed. */
export function currentUsage(stored: unknown, now = Date.now()): UsageTotals {
  const raw = stored as Partial<UsageTotals> | undefined;
  const day = utcDay(now);
  return {
    neurons: raw?.neurons?.day === day ? { ...raw.neurons } : { day, used: 0 },
    sarvam: { ...EMPTY_SARVAM, ...raw?.sarvam },
  };
}

export function addUsage(totals: UsageTotals, delta: UsageDelta): UsageTotals {
  const { sarvam } = totals;
  const cached = Math.min(delta.chat?.cached_tokens ?? 0, delta.chat?.prompt_tokens ?? 0);
  return {
    neurons: { ...totals.neurons, used: totals.neurons.used + (delta.neurons ?? 0) },
    sarvam: {
      prismInputTokens: sarvam.prismInputTokens + (delta.prismInputTokens ?? 0),
      embedInputTokens: sarvam.embedInputTokens + (delta.embedInputTokens ?? 0),
      // Cached tokens are part of prompt_tokens but billed at their own rate.
      chatInputTokens: sarvam.chatInputTokens + (delta.chat?.prompt_tokens ?? 0) - cached,
      chatCachedTokens: sarvam.chatCachedTokens + cached,
      chatOutputTokens: sarvam.chatOutputTokens + (delta.chat?.completion_tokens ?? 0),
    },
  };
}

export interface SarvamSpend {
  prism: number;
  embed: number;
  chat: number;
  total: number;
}

export function estimateSarvamInr(usage: SarvamUsage): SarvamSpend {
  const rates = SARVAM_INR_PER_MILLION;
  const prism = (usage.prismInputTokens * rates.prismInput) / 1e6;
  const embed = (usage.embedInputTokens * rates.embedInput) / 1e6;
  const chat =
    (usage.chatInputTokens * rates.chatInput +
      usage.chatCachedTokens * rates.chatCachedInput +
      usage.chatOutputTokens * rates.chatOutput) /
    1e6;
  return { prism, embed, chat, total: prism + embed + chat };
}

export async function getUsage(): Promise<UsageTotals> {
  return currentUsage((await chrome.storage.local.get(USAGE_KEY))[USAGE_KEY]);
}

let writes: Promise<unknown> = Promise.resolve();

export function recordUsage(delta: UsageDelta): Promise<void> {
  const next = writes.then(async () => {
    await chrome.storage.local.set({ [USAGE_KEY]: addUsage(await getUsage(), delta) });
  });
  writes = next.catch(() => undefined);
  return next;
}
