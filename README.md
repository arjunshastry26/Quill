<div align="center">

<img src="apps/extension/public/icons/icon128.png" alt="CharViz logo" width="96" />

# CharViz

**See the characters in the novel you're reading.**

Highlight a description in any English webnovel and CharViz paints the character beside the page.<br />
When their look changes in a later chapter, the portrait changes with them.

![Chrome Manifest V3](https://img.shields.io/badge/Chrome-Manifest_V3-e7b35a?style=flat-square&labelColor=1b2230)
![TypeScript strict](https://img.shields.io/badge/TypeScript-strict-e7b35a?style=flat-square&labelColor=1b2230)
![Powered by Sarvam AI](https://img.shields.io/badge/Powered_by-Sarvam_AI-e7b35a?style=flat-square&labelColor=1b2230)
![Runs on Cloudflare Workers](https://img.shields.io/badge/Runs_on-Cloudflare_Workers-e7b35a?style=flat-square&labelColor=1b2230)

[Demo](#demo) · [How it works](#how-it-works) · [Get started](#get-started) · [Deploy](#deploy)

</div>

---

## Why

Webnovels run for hundreds of chapters, and most have no illustrations. A character is described once in chapter 3, changes clothes in chapter 40, and by then you have forgotten both. Asking an image generator for help gives you a different face every time.

CharViz remembers. Each character you save keeps the same face from one chapter to the next, and only what the story changes is redrawn.

## Demo

<!-- To show the video here, edit this file on GitHub and drag the .mp4 onto the line below. -->

One short chapter, three highlights:

| You highlight | CharViz answers |
| --- | --- |
| *"…clad in a faded band t-shirt and cargo shorts, hair perpetually in a state of carefully disheveled art."* | **New Character: Ethan.** The passage you select doesn't name him. CharViz finds the name in the surrounding text. |
| *"Ethan stepped into the rain wearing a dark worn leather jacket over his faded band t-shirt…"* | **Updating: Ethan.** The same face, now in a leather jacket. His earlier look stays one click away under **Before**. |
| *"Clara stood by the bookshelf in a burgundy wool coat, silver round spectacles perched on her nose…"* | **New Character: Clara.** Someone new, so she gets her own portrait, spectacles, braid and all. |

Both end up in **Bookmarks** with their portrait, traits, chapter and original quote.

## Features

- **Highlight to visualize.** Select a passage, press **Visualize**, and the portrait appears in the side panel within seconds.
- **Consistent characters.** An outfit change edits the saved portrait instead of starting over.
- **Look history.** Switch between **Now** and **Before** to see how a character has changed.
- **Auto-Scan.** Let CharViz check paragraphs as you read, even on sites that block selecting text. It skips dialogue, site navigation and descriptions it has already seen.
- **Bookmarks for every novel.** Search by name or trait, reopen the source page, or download a portrait.
- **You have the last word.** **Regenerate** a portrait you don't like, or press **Force New Character** if it matched the wrong person.
- **A fair daily limit.** Everyone gets 10 portraits a day, and a bar shows how many are left.
- **Five art styles.** Illustrated fantasy, anime / manhwa, digital painting, comic ink and charcoal sketch.

## How it works

```mermaid
flowchart LR
    A[Paragraph] --> B{Sarvam Prism<br/>Is a character described?}
    B -- No --> X[Skip]
    B -- Yes --> C[EmbeddingGemma 2<br/>Seen them before?]
    H[Your highlight] --> C
    C --> D[Sarvam 105B<br/>Extract traits]
    D -- New character --> E[FLUX.2 klein<br/>Paint a portrait]
    D -- Known character --> F[FLUX.2 klein<br/>Edit the saved portrait]
    E --> G[Side panel]
    F --> G
```

| Model | Its job |
| --- | --- |
| **Sarvam Prism** | Decides whether an Auto-Scan paragraph describes how someone looks, before anything more expensive runs. Your own highlights skip this check. |
| **EmbeddingGemma 2** (on Sarvam) | Compares the passage with your saved characters. A name in the text also counts as a match. |
| **Sarvam 105B** | Extracts hair, eyes, outfit and more, decides between a new character and an update, and writes the image prompt. |
| **FLUX.2 klein 4B** (on Cloudflare) | Paints a new portrait, or edits the saved one. |

The extension never holds your Sarvam key. It talks to a small Cloudflare Worker that you own, and the Worker calls the models.

### Privacy

Your bookmarks, portraits and settings are stored in your browser. When a passage is processed, it goes through your Worker to Sarvam with a little surrounding text. The image prompt goes to Cloudflare, along with the saved portrait if one is being edited. A random install ID goes with each request, only to count daily portraits.

## Get started

You need **Node.js 22.19 or newer**, a [Sarvam API key](https://www.sarvam.ai) and a [Cloudflare account](https://dash.cloudflare.com/sign-up). Cloudflare's free plan is enough to start.

**1. Install**

```bash
git clone https://github.com/arjunshastry26/Quill.git
```

```bash
cd Quill && npm install
```

**2. Add your key**

```bash
cp apps/worker/.dev.vars.example apps/worker/.dev.vars
```

Open `apps/worker/.dev.vars` and fill in `SARVAM_API_KEY`. Git ignores this file. `PROXY_TOKEN` can stay empty on your own machine.

**3. Start the Worker**

```bash
npx wrangler login
```

```bash
npm run dev -w apps/worker
```

Leave it running. Images are generated on your Cloudflare account even during development, so they count towards its daily allowance.

**4. Build and load the extension**

In a second terminal, choose the Worker this build talks to. The example file points at the one you just started:

```bash
cp apps/extension/.env.example apps/extension/.env
```

```bash
npm run build -w apps/extension
```

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and choose `apps/extension/dist`.
3. Open CharViz from the toolbar and press **Test with Ethan sample**.

**5. Recreate the demo**

```bash
npx serve fixtures
```

Go to `http://localhost:3000/sample-chapter`, highlight Ethan's description and press **Visualize**. Bookmark him before you highlight the leather jacket, so CharViz has a portrait to update.

## Deploy

Run these from `apps/worker` to put the Worker online:

```bash
npx wrangler secret put SARVAM_API_KEY
```

```bash
npx wrangler deploy
```

Then set `VITE_PROXY_URL` in `apps/extension/.env` to the deployed URL and build the extension again. People who install that build have nothing to set up.

### Daily limits

The Worker counts portraits and refuses more once a limit is reached. Both limits are in `apps/worker/wrangler.jsonc`, and changing them takes another `npx wrangler deploy`:

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORTRAITS_PER_USER` | 10 | Portraits per install per day |
| `PORTRAITS_PER_DAY` | 75 | Portraits per day for everyone together, to stay inside Cloudflare's free allowance |

Both reset at 00:00 UTC (5:30 am in India). A portrait that fails is not counted.

> [!IMPORTANT]
> The limits cap images, not the Sarvam text checks before them. For a private build, also set a `PROXY_TOKEN` secret on the Worker and the same value as `VITE_PROXY_TOKEN`. In a public build anyone can read that token.

To block other websites as well, set `ALLOWED_ORIGIN` in `apps/worker/wrangler.jsonc` to `chrome-extension://YOUR_EXTENSION_ID` and deploy again. The ID is shown on `chrome://extensions`.

## What it costs

- **Images:** a new portrait uses about 104 Neurons and an edit about 126. Cloudflare's free 10,000 a day covers roughly 80 to 95 images.
- **Text:** Sarvam bills by the token. Auto-Scan runs the low-cost Prism check first, so most paragraphs go no further.

Your Cloudflare and Sarvam dashboards have the exact figures.

## Project structure

```text
apps/extension     Chrome extension: side panel, highlight button, Auto-Scan, local database
apps/worker        Cloudflare Worker: holds the API key and calls the models
packages/shared    Types, prompts, thresholds and vector maths used by both
fixtures           The sample chapter from the demo
tests              Vitest suite
```

**Built with** TypeScript, React, Vite, Tailwind CSS, IndexedDB, Zod and Cloudflare Workers.

Check a change before you commit it:

```bash
npm run typecheck && npm test && npm run build
```

## Troubleshooting

| Problem | What to do |
| --- | --- |
| "Something went wrong" | The code in brackets says what failed, and the Worker's log has the details (`npx wrangler tail` if it is deployed). If Sarvam rejected the key, check `SARVAM_API_KEY` in `.dev.vars`, or set the secret again if the Worker is deployed. |
| CharViz can't reach the Worker | Make sure step 3 is still running and `VITE_PROXY_URL` is right, then rebuild the extension. |
| Output was flagged | Cloudflare's safety filter stopped the image. Press **Regenerate**, or highlight a different part of the passage. |
| No **Visualize** button | Refresh pages that were open before you loaded the extension. It doesn't run on `file://` pages. |
| An outfit change drew a new person | Bookmark the first portrait before you highlight the change. |
| Edits fail or ignore the saved portrait | Lower `EDIT_REFERENCE_MAX_SIDE` in `packages/shared/src/constants.ts` to 511, then rebuild the extension. |
