import { MAX_PASSAGE_CHARS, MIN_SELECTION_CHARS } from "@charviz/shared";
import type { PassagePayload } from "@charviz/shared";
import { normalizeText } from "../lib/filter";
import { closestBlock, guessChapter, surroundingContext } from "./extractor";

const STYLES = `
  button {
    all: initial;
    position: fixed;
    z-index: 2147483647;
    display: none;
    padding: 6px 12px;
    border-radius: 999px;
    background: #1b2230;
    color: #f3d9a4;
    border: 1px solid #e7b35a;
    box-shadow: 0 4px 14px rgb(0 0 0 / 0.3);
    font: 600 13px/1.2 system-ui, sans-serif;
    cursor: pointer;
  }
  button:hover { background: #28324a; }
  button:focus-visible { outline: 2px solid #e7b35a; outline-offset: 2px; }
`;

/** Checks the node itself, since the block around it can lie outside the editable part. */
function isEditable(node: Node | null): boolean {
  const element = node instanceof Element ? node : node?.parentElement;
  if (!element) return false;
  return (element as HTMLElement).isContentEditable || element.closest("input, textarea") !== null;
}

/** The selected text with its context, or null when it is unsuitable. */
export function readSelection(): PassagePayload | null {
  const selection = document.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
  const text = normalizeText(selection.toString());
  if (text.length < MIN_SELECTION_CHARS || text.length > MAX_PASSAGE_CHARS) return null;
  const block = closestBlock(selection.getRangeAt(0).startContainer);
  return { text, context: surroundingContext(block, text), chapter: guessChapter(document) };
}

/** Mounts the floating button in a shadow root, so page styles cannot affect it. */
export function mountPill(onVisualize: (passage: PassagePayload) => void): () => void {
  const host = document.createElement("charviz-pill");
  const shadow = host.attachShadow({ mode: "open" });
  const style = document.createElement("style");
  style.textContent = STYLES;
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = "Visualize";
  shadow.append(style, button);
  document.documentElement.append(host);

  let passage: PassagePayload | null = null;
  const hide = () => {
    button.style.display = "none";
  };
  const refresh = () => {
    const selection = document.getSelection();
    passage = isEditable(selection?.anchorNode ?? null) ? null : readSelection();
    const rects = passage ? selection?.getRangeAt(0).getClientRects() : undefined;
    const last = rects?.[rects.length - 1];
    if (!passage || !last) {
      hide();
      return;
    }
    button.style.display = "block";
    const { width, height } = button.getBoundingClientRect();
    const left = Math.min(Math.max(8, last.right - width / 2), window.innerWidth - width - 8);
    const below = last.bottom + 8;
    const top = below + height > window.innerHeight ? last.top - height - 8 : below;
    button.style.left = `${left}px`;
    button.style.top = `${Math.max(8, top)}px`;
  };

  let timer = 0;
  const schedule = () => {
    clearTimeout(timer);
    timer = window.setTimeout(refresh, 200);
  };
  // Keeps the page selection when the button is pressed.
  button.addEventListener("mousedown", (event) => event.preventDefault());
  button.addEventListener("click", (event) => {
    // Page scripts can dispatch clicks too, and a run costs money.
    if (!event.isTrusted || !passage) return;
    onVisualize(passage);
    hide();
  });
  document.addEventListener("selectionchange", schedule);
  window.addEventListener("scroll", schedule, { passive: true, capture: true });
  window.addEventListener("resize", schedule);

  return () => {
    clearTimeout(timer);
    document.removeEventListener("selectionchange", schedule);
    window.removeEventListener("scroll", schedule, { capture: true });
    window.removeEventListener("resize", schedule);
    host.remove();
  };
}
