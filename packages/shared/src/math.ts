import { EMBEDDING_DIMENSIONS } from "./constants";

export type NumericVector = ArrayLike<number>;

/** Raw dot product. Throws on mismatched lengths, which always indicates a bug or corrupt data. */
export function dotProduct(a: NumericVector, b: NumericVector): number {
  if (a.length !== b.length) {
    throw new RangeError(`Vector length mismatch: ${a.length} vs ${b.length}`);
  }
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) sum += (a[i] as number) * (b[i] as number);
  return sum;
}

/** Returns a unit-length copy. Vectors that are already unit length (or zero) are copied unchanged. */
export function normalizeVector(vector: NumericVector): Float32Array {
  const out = Float32Array.from(vector);
  const norm = Math.sqrt(dotProduct(vector, vector));
  if (norm === 0 || !Number.isFinite(norm) || Math.abs(norm - 1) <= 1e-3) return out;
  for (let i = 0; i < out.length; i += 1) out[i] = (vector[i] as number) / norm;
  return out;
}

/** Cosine similarity for vectors of any magnitude. Zero vectors yield 0. */
export function cosineSimilarity(a: NumericVector, b: NumericVector): number {
  const dot = dotProduct(a, b);
  const denominator = Math.sqrt(dotProduct(a, a)) * Math.sqrt(dotProduct(b, b));
  if (denominator === 0 || !Number.isFinite(denominator)) return 0;
  return Math.max(-1, Math.min(1, dot / denominator));
}

/** Validates an embedding from the API and returns it in its storage form. */
export function toEmbedding(vector: NumericVector): Float32Array {
  if (vector.length !== EMBEDDING_DIMENSIONS) {
    throw new RangeError(`Expected a ${EMBEDDING_DIMENSIONS}-dim embedding, got ${vector.length}`);
  }
  for (let i = 0; i < vector.length; i += 1) {
    if (!Number.isFinite(vector[i])) throw new RangeError("Embedding contains a non-finite value");
  }
  return normalizeVector(vector);
}

/** Rough English token estimate, used only when an upstream response omits usage data. */
export function estimateTokens(text: string): number {
  return text.length === 0 ? 0 : Math.ceil(text.length / 4);
}
