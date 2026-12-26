import type { ContentMessage, MessageReply } from "@charviz/shared";

/** False once the extension has been reloaded or removed, leaving this script orphaned. */
export function isConnected(): boolean {
  return Boolean(chrome.runtime?.id);
}

/** Sends a message to the background. Resolves to null if it failed or nobody is listening. */
export async function send<T>(message: ContentMessage): Promise<T | null> {
  if (!isConnected()) return null;
  try {
    const reply = (await chrome.runtime.sendMessage(message)) as MessageReply<T> | undefined;
    return reply?.ok ? reply.value : null;
  } catch {
    return null;
  }
}
