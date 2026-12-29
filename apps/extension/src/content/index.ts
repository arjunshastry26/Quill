import type {
  BackgroundToContentMessage,
  ContentReadyReply,
  ParagraphMark,
} from "@charviz/shared";
import { normalizeText } from "../lib/filter";
import { AutoScanner } from "./autoscan";
import { findUnits } from "./extractor";
import { characterAt, markUnit } from "./marks";
import { isConnected, send } from "./messaging";
import { mountPill, readSelection } from "./pill";

declare global {
  // Present when this page already has a content script.
  var charvizInstance: { alive(): boolean; dispose(): void } | undefined;
}

function applyMark(mark: ParagraphMark): void {
  const text = normalizeText(mark.text);
  const unit = findUnits().find((candidate) => candidate.text.includes(text));
  if (unit) markUnit(unit, mark);
}

function start(): void {
  const scanner = new AutoScanner(markUnit);
  const removePill = mountPill((passage) => void send({ type: "VISUALIZE_SELECTION", passage }));

  const onClick = (event: MouseEvent) => {
    if (!event.isTrusted || !(event.target instanceof Element)) return;
    if (event.target.closest("a, button, input")) return;
    const characterId = characterAt(event);
    if (!characterId) return;
    // Finishing a text selection also produces a click.
    if (document.getSelection()?.isCollapsed === false) return;
    void send({ type: "OPEN_CHARACTER", characterId });
  };

  const onMessage = (
    message: BackgroundToContentMessage,
    _sender: chrome.runtime.MessageSender,
    respond: (reply: unknown) => void,
  ) => {
    switch (message.type) {
      case "SET_AUTOSCAN":
        if (message.enabled) scanner.start();
        else scanner.stop();
        respond(null);
        break;
      case "GET_SELECTION":
        respond(readSelection());
        break;
      case "MARK_PARAGRAPH":
        applyMark(message.mark);
        respond(null);
        break;
    }
  };

  const onUnload = () => scanner.stop();
  document.addEventListener("click", onClick);
  window.addEventListener("beforeunload", onUnload);
  chrome.runtime.onMessage.addListener(onMessage);

  globalThis.charvizInstance = {
    alive: isConnected,
    dispose() {
      scanner.stop();
      removePill();
      document.removeEventListener("click", onClick);
      window.removeEventListener("beforeunload", onUnload);
    },
  };

  void send<ContentReadyReply>({ type: "CONTENT_READY" }).then((reply) => {
    if (!reply) return;
    reply.marks.forEach(applyMark);
    if (reply.autoScan) scanner.start();
  });
}

if (!globalThis.charvizInstance?.alive()) {
  globalThis.charvizInstance?.dispose();
  start();
}
