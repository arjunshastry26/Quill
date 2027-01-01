import {
  DEFAULT_IMAGE_SIZE,
  EMBEDDING_DIMENSIONS,
  MAX_ART_STYLE_CHARS,
  MAX_CONTEXT_CHARS,
  MAX_IMAGE_SIZE,
  MAX_INPUT_IMAGE_BYTES,
  MAX_MATCHED_PROFILES,
  MAX_PROMPT_CHARS,
  MAX_TEXT_CHARS,
  MIN_IMAGE_SIZE,
} from "@charviz/shared";
import { z } from "zod";

/* ---------- Requests ---------- */

const passageText = z.string().trim().min(1).max(MAX_TEXT_CHARS);

export const gateRequestSchema = z.strictObject({ text: passageText });

export const embedRequestSchema = z.strictObject({
  text: passageText,
  prefixMode: z.enum(["similarity", "document", "query"]).default("similarity"),
});

export const MAX_TRAIT_CHARS = 500;

/** Profiles saved before traits were capped are shortened, not rejected. */
const storedTrait = z.string().transform((value) => value.slice(0, MAX_TRAIT_CHARS));

const traitsShape = {
  hair: storedTrait,
  eyes: storedTrait,
  outfit: storedTrait,
  build: storedTrait,
  accessories: storedTrait,
  extra: storedTrait,
};

export const extractRequestSchema = z.strictObject({
  passage: passageText,
  context: z.string().max(MAX_CONTEXT_CHARS).optional(),
  artStyle: z.string().trim().min(1).max(MAX_ART_STYLE_CHARS),
  matchedProfiles: z
    .array(
      z.strictObject({
        id: z.string().min(1).max(100),
        name: z.string().min(1).max(200),
        traits: z.strictObject(traitsShape),
      }),
    )
    .max(MAX_MATCHED_PROFILES),
  forceNew: z.boolean().optional(),
});

/** Multipart values arrive as strings. */
const numericField = z
  .string()
  .trim()
  .regex(/^-?\d+(\.\d+)?$/, "must be a number")
  .transform(Number);

const dimensionField = numericField
  .transform((value) => Math.min(MAX_IMAGE_SIZE, Math.max(MIN_IMAGE_SIZE, Math.round(value))))
  .default(DEFAULT_IMAGE_SIZE);

export const renderRequestSchema = z.strictObject({
  prompt: z.string().trim().min(1).max(MAX_PROMPT_CHARS),
  seed: numericField.pipe(z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)).optional(),
  guidance: numericField.pipe(z.number().min(0).max(30)).optional(),
  width: dimensionField,
  height: dimensionField,
  input_image_0: z
    .instanceof(Blob)
    .refine((file) => file.type === "image/jpeg" || file.type === "image/png", {
      message: "must be image/jpeg or image/png",
    })
    .refine((file) => file.size > 0 && file.size <= MAX_INPUT_IMAGE_BYTES, {
      message: "must be between 1 byte and 4 MB",
    })
    .optional(),
});

export type ParsedRenderRequest = z.output<typeof renderRequestSchema>;

/* ---------- Upstream responses ---------- */

const probability = z.number().min(0).max(1);

export const prismResponseSchema = z.object({
  answers: z.object({
    has_visuals: z.object({ type: z.literal("noul"), noul: probability }),
    action: z.object({
      type: z.literal("choice"),
      choice: z.enum(["new_character", "trait_update", "ignore"]),
      confidence: z.number().optional(),
      probabilities: z.object({
        new_character: probability.optional(),
        trait_update: probability.optional(),
        ignore: probability.optional(),
      }),
    }),
    richness: z.object({
      type: z.literal("score"),
      score: z.number(),
      confidence: z.number().optional(),
      legend: z.record(z.string(), z.string()).optional(),
      probabilities: z.record(z.string(), z.number()).optional(),
    }),
  }),
  usage: z
    .object({ input_tokens: z.number(), output_tokens: z.number().default(0) })
    .optional(),
});

export const embeddingResponseSchema = z.object({
  data: z
    .array(z.object({ embedding: z.array(z.number()).length(EMBEDDING_DIMENSIONS) }))
    .min(1),
  usage: z.object({ prompt_tokens: z.number(), total_tokens: z.number() }).optional(),
});

export const chatResponseSchema = z.object({
  choices: z
    .array(
      z.object({
        message: z.object({ content: z.string().nullable() }),
      }),
    )
    .min(1),
  usage: z
    .object({
      prompt_tokens: z.number(),
      completion_tokens: z.number(),
      prompt_tokens_details: z.object({ cached_tokens: z.number().nullish() }).nullish(),
    })
    .optional(),
});

export const extractionSchema = z.object({
  mode: z.enum(["new", "update", "skip"]),
  matched_character_id: z.string().nullable(),
  character_name: z.string(),
  traits: z.object({
    hair: z.string(),
    eyes: z.string(),
    outfit: z.string(),
    build: z.string(),
    accessories: z.string(),
    extra: z.string(),
  }),
  setting_hint: z.string(),
  image_prompt: z.string(),
});
