# CharViz

CharViz is a Chrome extension that turns character descriptions in English webnovels into portraits. It keeps a Character Codex on your device, so a character looks the same from chapter to chapter and changes only when the story says so.

```text
apps/extension     Chrome extension (Manifest V3, React, Vite)
apps/worker        Cloudflare Worker that holds the API key and calls Sarvam and Workers AI
packages/shared    Types, constants, prompts and vector maths used by both
fixtures           A sample chapter for trying the extension
tests              Vitest suite
```

Requires Node.js 22.19 or newer, because the current Wrangler does. You also need a [Sarvam](https://www.sarvam.ai) API key and a Cloudflare account (the free plan is enough to start).

## Local development

```bash
npm install
```

```bash
cp apps/worker/.dev.vars.example apps/worker/.dev.vars
```

Put your Sarvam key in `apps/worker/.dev.vars`, then log in and start the Worker. `PROXY_TOKEN` can stay empty locally.

```bash
npx wrangler login
```

```bash
npm run dev -w apps/worker
```

This runs `wrangler dev --remote`. Workers AI has no local version, so image generation uses your Cloudflare account and its Neuron allowance even during development.

In a second terminal, build the extension:

```bash
npm run build -w apps/extension
```

Load it in Chrome:

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and choose `apps/extension/dist`.
3. Click the CharViz icon, open **Settings**, enter `http://localhost:8787` and press **Test Connection**.

After rebuilding, press the reload button on the extension's card and refresh open novel pages.

## Try it on the sample chapter

```bash
npx serve fixtures
```

Open the address it prints, followed by `/sample-chapter`. Highlight the first paragraph and press **Visualize**, or turn on **Auto-Scan** and scroll. Save Ethan with **Bookmark** before scanning, so the near-duplicate and the outfit change can be matched to him.

Opening the file directly (`file://`) does not work, because the extension only runs on `http` and `https` pages.

## Deploy

Run these inside `apps/worker`:

```bash
npx wrangler login
```

```bash
npx wrangler secret put SARVAM_API_KEY
```

```bash
npx wrangler secret put PROXY_TOKEN
```

```bash
npx wrangler deploy
```

Use a long random string for `PROXY_TOKEN`. Without it, anyone who finds the Worker URL can spend your credits. Enter the deployed URL and the same token in the extension's Settings.

### Restrict the Worker to your extension

Copy the extension's ID from `chrome://extensions`, set it in `apps/worker/wrangler.jsonc`, and deploy again:

```jsonc
"vars": {
  "ALLOWED_ORIGIN": "chrome-extension://YOUR_EXTENSION_ID",
```

Separate several origins with commas. The ID of an unpacked extension depends on its folder, so it changes if you move the project. This blocks other websites; `PROXY_TOKEN` is what stops direct requests.

## Checks

```bash
npm run typecheck
```

```bash
npm test
```

```bash
npm run build
```

`npm run build` also verifies that the extension can be loaded, and bundles the Worker with `wrangler deploy --dry-run`. After changing bindings in `wrangler.jsonc`, run `npm run types -w apps/worker`.

## How a passage is processed

| Step | Service | Runs when |
| --- | --- | --- |
| Filter | Local | Always. Drops dialogue, navigation and paragraphs seen before |
| Gate | Sarvam Prism | Auto-Scan only. A manual highlight always goes ahead |
| Embed and match | EmbeddingGemma 2 | Finds saved characters by name, then by similarity |
| Extract | Sarvam 105B | Decides between a new character and an update, and writes the prompt |
| Render | FLUX.2 klein 4B | Draws a new portrait, or edits the saved one |

Portraits, traits and settings stay in your browser. Passages with some surrounding text go through your Worker to Sarvam, and image prompts and reference portraits go to Cloudflare.

## Troubleshooting

- **Sarvam rejected the API key (403):** set `SARVAM_API_KEY` again. Sarvam answers 403, not 401, for a bad key.
- **Output was flagged:** edit the image prompt under the portrait, or untick the reference portrait, and press **Regenerate**.
- **Edits ignore the saved portrait or are rejected:** references are sent at up to 1024 px, but Cloudflare's launch note for this model asks for less than 512x512. Lower `EDIT_REFERENCE_MAX_SIDE` in `packages/shared/src/constants.ts` to 511 and rebuild.
- **Usage meters:** these are estimates made by the extension. Your Cloudflare and Sarvam dashboards are authoritative.
