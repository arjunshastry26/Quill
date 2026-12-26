import { DEFAULT_IMAGE_SIZE, EDIT_REFERENCE_MAX_SIDE } from "@charviz/shared";

export function base64ToBlob(base64: string, mimeType: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mimeType });
}

export async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const chunks: string[] = [];
  // Chunked, because spreading a whole image would exceed the argument limit.
  for (let i = 0; i < bytes.length; i += 0x8000) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + 0x8000)));
  }
  return btoa(chunks.join(""));
}

export async function blobToDataUrl(blob: Blob): Promise<string> {
  return `data:${blob.type};base64,${await blobToBase64(blob)}`;
}

export function dataUrlToBlob(dataUrl: string): Blob {
  const match = /^data:([^;,]+);base64,(.*)$/s.exec(dataUrl);
  if (!match) throw new Error("Invalid image data URL");
  return base64ToBlob(match[2] as string, match[1] as string);
}

/** Re-encodes an image. Uses OffscreenCanvas, since a service worker has no DOM. */
async function transcode(
  blob: Blob,
  type: "image/webp" | "image/jpeg",
  quality: number,
  maxSide: number,
): Promise<Blob> {
  const bitmap = await createImageBitmap(blob);
  try {
    const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Could not create a 2D canvas context");
    context.drawImage(bitmap, 0, 0, width, height);
    return await canvas.convertToBlob({ type, quality });
  } finally {
    bitmap.close();
  }
}

/** Storage format for IndexedDB. */
export function toStorageWebp(blob: Blob): Promise<Blob> {
  return transcode(blob, "image/webp", 0.85, DEFAULT_IMAGE_SIZE);
}

/** Reference format for `/render`: JPEG is accepted by every multipart image decoder. */
export function toEditJpeg(blob: Blob): Promise<Blob> {
  return transcode(blob, "image/jpeg", 0.9, EDIT_REFERENCE_MAX_SIDE);
}
