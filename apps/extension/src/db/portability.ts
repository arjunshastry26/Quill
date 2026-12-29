import { MAX_PREVIOUS_PORTRAITS, TRAIT_KEYS, UNSPECIFIED, toEmbedding } from "@charviz/shared";
import type { CharacterRecord, CharacterTraits } from "@charviz/shared";
import { base64ToBlob, blobToBase64 } from "../lib/image";
import { getAllCharacters, getCharacter, putCharacter } from "./charvizDb";

const FORMAT = "charviz-codex";
const VERSION = 1;

interface PortableImage {
  mimeType: string;
  base64: string;
}

type PortableCharacter = Omit<CharacterRecord, "embedding" | "imageBlob" | "previousBlobs"> & {
  embedding: number[];
  image: PortableImage;
  previousImages: PortableImage[];
};

interface PortableCodex {
  format: typeof FORMAT;
  version: typeof VERSION;
  exportedAt: string;
  characters: PortableCharacter[];
}

export interface ImportSummary {
  imported: number;
  unchanged: number;
  invalid: number;
}

async function toPortableImage(blob: Blob): Promise<PortableImage> {
  return { mimeType: blob.type || "image/webp", base64: await blobToBase64(blob) };
}

export async function exportCodex(): Promise<string> {
  const characters: PortableCharacter[] = [];
  for (const record of await getAllCharacters()) {
    const { embedding, imageBlob, previousBlobs, ...rest } = record;
    characters.push({
      ...rest,
      embedding: Array.from(embedding),
      image: await toPortableImage(imageBlob),
      previousImages: await Promise.all(previousBlobs.map(toPortableImage)),
    });
  }
  const codex: PortableCodex = {
    format: FORMAT,
    version: VERSION,
    exportedAt: new Date().toISOString(),
    characters,
  };
  return JSON.stringify(codex);
}

type Fields = Record<string, unknown>;

function isFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown, required: string): string;
function text(value: unknown): string;
function text(value: unknown, required?: string): string {
  if (typeof value === "string" && (value !== "" || required === undefined)) return value;
  if (required !== undefined) throw new Error(`Missing ${required}`);
  return "";
}

function timestamp(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : Date.now();
}

function parseImage(value: unknown): Blob {
  if (!isFields(value)) throw new Error("Missing image");
  const mimeType = text(value.mimeType, "image type");
  if (!/^image\/(webp|png|jpeg)$/.test(mimeType)) throw new Error("Unsupported image type");
  const blob = base64ToBlob(text(value.base64, "image data"), mimeType);
  if (blob.size === 0) throw new Error("Empty image");
  return blob;
}

function parseCharacter(value: unknown): CharacterRecord {
  if (!isFields(value)) throw new Error("Not an object");
  const rawTraits = isFields(value.traits) ? value.traits : {};
  const traits = Object.fromEntries(
    TRAIT_KEYS.map((key) => [key, text(rawTraits[key]) || UNSPECIFIED]),
  ) as unknown as CharacterTraits;
  if (!Array.isArray(value.embedding)) throw new Error("Missing embedding");
  const previous = Array.isArray(value.previousImages) ? value.previousImages : [];
  const sourceUrl = text(value.sourceUrl);
  return {
    id: text(value.id, "id"),
    novelKey: text(value.novelKey, "novelKey"),
    name: text(value.name, "name"),
    traits,
    embedding: toEmbedding(value.embedding as number[]),
    imageBlob: parseImage(value.image),
    previousBlobs: previous.slice(0, MAX_PREVIOUS_PORTRAITS).map(parseImage),
    sourceQuote: text(value.sourceQuote),
    chapter: text(value.chapter),
    // The URL is rendered as a link, so only web addresses are accepted.
    sourceUrl: /^https?:\/\//i.test(sourceUrl) ? sourceUrl : "",
    artStyle: text(value.artStyle),
    createdAt: timestamp(value.createdAt),
    updatedAt: timestamp(value.updatedAt),
  };
}

/** Merges an export into the local Codex. For a shared id, the most recently updated copy wins. */
export async function importCodex(json: string): Promise<ImportSummary> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new Error("This file is not valid JSON.");
  }
  if (!isFields(parsed) || parsed.format !== FORMAT || !Array.isArray(parsed.characters)) {
    throw new Error("This file is not a CharViz Codex export.");
  }
  if (parsed.version !== VERSION) {
    throw new Error(`Unsupported Codex version: ${String(parsed.version)}`);
  }
  const summary: ImportSummary = { imported: 0, unchanged: 0, invalid: 0 };
  for (const entry of parsed.characters) {
    let character: CharacterRecord;
    try {
      character = parseCharacter(entry);
    } catch {
      summary.invalid += 1;
      continue;
    }
    const existing = await getCharacter(character.id);
    if (existing && existing.updatedAt >= character.updatedAt) {
      summary.unchanged += 1;
    } else {
      await putCharacter(character);
      summary.imported += 1;
    }
  }
  return summary;
}
