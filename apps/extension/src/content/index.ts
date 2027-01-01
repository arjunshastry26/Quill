import type {
  BackgroundToContentMessage,
  ContentReadyReply,
  ParagraphMark,
} from "@charviz/shared";
import { normalizeText } from "../lib/filter";
import { backgroundNeeded } from "../lib/pages";
import { AutoScanner } from "./autoscan";
import { findUnits } from "./extractor";
import { characterAt, markUnit } from "./marks";
import { isConnected, send } from "./messaging";
import { mountPill, readSelection } from "./pill";

declare global {
  // Present when this page already has a content script.
  var charvizInstance: { alive(): boolean; dispose(): void } | undefined;
}

function applyMarks(marks: ParagraphMark[]): void {
  if (marks.length === 0) return;
  // Reading the page is the slow part. Marking changes no text, so one reading serves them all.
  const units = findUnits();
  for (const mark of marks) {
    const text = normalizeText(mark.text);
    const unit = units.find((candidate) => candidate.text.includes(text));
    if (unit) markUnit(unit, mark);
  }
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
        applyMarks([message.mark]);
        respond(null);
        break;
    }
  };

  const greet = async () => {
    if (!(await backgroundNeeded(location.href))) return;
    const reply = await send<ContentReadyReply>({ type: "CONTENT_READY" });
    if (!reply) return;
    applyMarks(reply.marks);
    if (reply.autoScan) scanner.start();
  };

  // Not "beforeunload", which also fires for a download link, where the reader stays on the page.
  const onLeave = () => scanner.stop();
  // Back and Forward can bring a page back as it was left, without running this script again.
  const onReturn = (event: PageTransitionEvent) => {
    if (event.persisted) void greet();
  };

  document.addEventListener("click", onClick);
  window.addEventListener("pagehide", onLeave);
  window.addEventListener("pageshow", onReturn);
  chrome.runtime.onMessage.addListener(onMessage);

  globalThis.charvizInstance = {
    alive: isConnected,
    dispose() {
      scanner.stop();
      removePill();
      document.removeEventListener("click", onClick);
      window.removeEventListener("pagehide", onLeave);
      window.removeEventListener("pageshow", onReturn);
    },
  };

  void greet();
}

if (!globalThis.charvizInstance?.alive()) {
  globalThis.charvizInstance?.dispose();
  start();
}
