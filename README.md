<div align="center">

<h1><img src="docs/images/banner.svg" alt="CharViz: see the characters in the novel you're reading" width="100%" /></h1>

**Highlight a description in any English webnovel, and CharViz paints the character beside the page.**<br />
When their look changes in a later chapter, the portrait changes with them.

![Version 1.4.2](https://img.shields.io/badge/Version-1.4.2-e7b35a?style=for-the-badge&labelColor=1b2230)
![Chrome Manifest V3](https://img.shields.io/badge/Chrome-Manifest_V3-e7b35a?style=for-the-badge&logo=googlechrome&logoColor=e7b35a&labelColor=1b2230)
![TypeScript strict](https://img.shields.io/badge/TypeScript-Strict-e7b35a?style=for-the-badge&logo=typescript&logoColor=e7b35a&labelColor=1b2230)
![Runs on Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-e7b35a?style=for-the-badge&logo=cloudflare&logoColor=e7b35a&labelColor=1b2230)
![Powered by Sarvam AI](https://img.shields.io/badge/Powered_by-Sarvam_AI-e7b35a?style=for-the-badge&labelColor=1b2230)

### [See it in action](#see-it-in-action) &nbsp;·&nbsp; [Features](#features) &nbsp;·&nbsp; [How it works](#how-it-works) &nbsp;·&nbsp; [Get started](#get-started) &nbsp;·&nbsp; [Deploy](#deploy)

</div>

<br />

> A character is described once in chapter 3, changes clothes in chapter 40, and by then you have forgotten both. Ask an image generator for help and you get a different face every time.
>
> **CharViz remembers.** Each character you save keeps the same face from one chapter to the next, and only what the story changes is redrawn.

## See it in action

<!-- To show a demo video here, edit this file on GitHub and drag the .mp4 onto the line below. -->

<div align="center">

<img src="docs/images/looks.svg" alt="Ethan in a band t-shirt, the same Ethan in a leather jacket, and Clara in a burgundy coat and spectacles" width="100%" />

<sub>Drawn for this page. CharViz paints much more detailed portraits, in the art style you pick.</sub>

</div>

One short chapter, three highlights:

| | You highlight | CharViz answers |
| :-: | --- | --- |
| **1** | *"…clad in a faded band t-shirt and cargo shorts, hair perpetually in a state of carefully disheveled art."* | **New Character: Ethan.** If you leave his name out of the selection, CharViz finds it in the surrounding text. |
| **2** | *"Ethan stepped into the rain wearing a dark worn leather jacket over his faded band t-shirt…"* | **Updating: Ethan.** The same face, now in a leather jacket. His earlier look stays one click away under **Before**. |
| **3** | *"Clara stood by the bookshelf in a burgundy wool coat, silver round spectacles perched on her nose…"* | **New Character: Clara.** Someone new, so she gets her own portrait, spectacles, braid and all. |

Bookmark them, and both are kept with their portrait, traits, chapter and original quote.

## Features

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>Highlight to visualize</h3>
      Select a passage, press <b>Visualize</b>, and the portrait appears in the side panel.
    </td>
    <td width="50%" valign="top">
      <h3>The same face every time</h3>
      An outfit change edits the saved portrait instead of starting over.
    </td>
  </tr>
  <tr>
    <td valign="top">
      <h3>Auto-Scan</h3>
      CharViz checks paragraphs as you read, even on sites that block selecting text. It skips dialogue, menus and anything it has already seen.
    </td>
    <td valign="top">
      <h3>Look history</h3>
      Switch between <b>Now</b> and <b>Before</b> to see how a character has changed.
    </td>
  </tr>
  <tr>
    <td valign="top">
      <h3>Bookmarks for every novel</h3>
      Search by name or trait, go back to the source page, or download a portrait.
    </td>
    <td valign="top">
      <h3>You have the last word</h3>
      <b>Regenerate</b> a portrait you don't like, or press <b>Force New Character</b> if it matched the wrong person.
    </td>
  </tr>
</table>

**Five art styles:** `Illustrated fantasy` `Anime / manhwa` `Digital painting` `Comic ink` `Charcoal sketch`

**A fair daily limit:** everyone gets 10 portraits a day, and a bar shows how many are left.

## How it works

```mermaid
flowchart LR
    H([Your highlight]) --> C
    A([Auto-Scan paragraph]) --> B{"<b>Sarvam Prism</b><br/>Is someone described?"}
    B -- No --> X([Skip])
    B -- Yes --> C["<b>EmbeddingGemma 2</b><br/>Seen them before?"]
    C --> D["<b>Sarvam 105B</b><br/>Extract the traits"]
    D -- New character --> E["<b>FLUX.2 klein</b><br/>Paint a portrait"]
    D -- Known character --> F["<b>FLUX.2 klein</b><br/>Edit the saved one"]
    E --> G([Side panel])
    F --> G

    classDef io fill:#e7b35a,stroke:#e7b35a,color:#1a1408
    classDef model fill:#1b2230,stroke:#e7b35a,color:#e8ebf2
    classDef skip fill:#263044,stroke:#34405a,color:#a3adc2
    class H,A,G io
    class B,C,D,E,F model
    class X skip
```

| Model | Its job |
| --- | --- |
| **Sarvam Prism** | Decides whether an Auto-Scan paragraph describes how someone looks, before anything more expensive runs. Your own highlights skip this check. |
| **EmbeddingGemma 2** (on Sarvam) | Compares the passage with your saved characters. A name in the text also counts as a match. |
| **Sarvam 105B** | Extracts hair, eyes, outfit and more, decides between a new character and an update, and writes the image prompt. |
| **FLUX.2 klein 4B** (on Cloudflare) | Paints a new portrait, or edits the saved one. |

The extension never holds your Sarvam key. It talks to a small Cloudflare Worker that you own, and the Worker calls the models.

> [!NOTE]
> **Your library stays with you.** Bookmarks, with the address of the page they are from, portraits and settings are stored in your browser. So are the last 30 portraits you did not bookmark, with their passages, a little surrounding text and the page address, so that coming back to a page does not paint them again. They stay after you close the browser, until newer ones replace them, you press **Clear unsaved portraits** in Settings, or you remove the extension. Portraits from private windows are not kept this way. To paint a portrait, the passage and a little surrounding text go through your Worker to Sarvam. The image prompt goes to Cloudflare, along with the saved portrait if one is being edited. A random install ID goes with each request, only to count daily portraits and text checks.

## Get started

**You need:**

- **Node.js 22.19 or newer** (check with `node -v`)
- A [Sarvam API key](https://www.sarvam.ai)
- A [Cloudflare account](https://dash.cloudflare.com/sign-up). The free plan is enough to start.

### 1. Install

```bash
git clone https://github.com/arjunshastry26/Quill.git
cd Quill
npm install
```

### 2. Add your key

```bash
cp apps/worker/.dev.vars.example apps/worker/.dev.vars
```

Open `apps/worker/.dev.vars` and fill in `SARVAM_API_KEY`. Git ignores this file. `PROXY_TOKEN` can stay empty on your own machine.

### 3. Start the Worker

```bash
npx wrangler login
npm run dev -w apps/worker
```

Leave it running. Images are generated on your Cloudflare account even during development, so they count towards its daily allowance.

> [!TIP]
> New to Cloudflare? If it asks for a `workers.dev` subdomain, open **Workers & Pages** in the dashboard, pick any name, and start the Worker again.

### 4. Build and load the extension

In a second terminal, choose the Worker this build talks to. The example file points at the one you just started:

```bash
cp apps/extension/.env.example apps/extension/.env
npm run build -w apps/extension
```

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and choose `apps/extension/dist`.
3. Open CharViz from the toolbar and press **Test with Ethan sample**.

### 5. Recreate the demo

```bash
npx serve fixtures
```

Go to `http://localhost:3000/sample-chapter`, highlight Ethan's description and press **Visualize**. **Bookmark him before you highlight the leather jacket**, so CharViz has a portrait to update.

## Deploy

Run these from `apps/worker` to put the Worker online:

```bash
npx wrangler secret put SARVAM_API_KEY
npx wrangler deploy
```

Then set `VITE_PROXY_URL` in `apps/extension/.env` to the deployed URL and build the extension again. People who install that build have nothing to set up.

> [!IMPORTANT]
> The daily limits cap what others can spend, but install IDs are not proof of a person, so someone determined can use up the whole day's allowance. For a private build, also set a `PROXY_TOKEN` secret on the Worker and the same value as `VITE_PROXY_TOKEN`. In a public build anyone can read that token.

<details>
<summary><b>Change the daily limits</b></summary>

<br />

The Worker counts portraits and text checks, and refuses more once a limit is reached. The limits are in `apps/worker/wrangler.jsonc`, and changing them takes another `npx wrangler deploy`:

| Variable | Default | Meaning |
| --- | :-: | --- |
| `PORTRAITS_PER_USER` | 10 | Portraits per install per day |
| `PORTRAITS_PER_DAY` | 75 | Portraits per day for everyone together, to stay inside Cloudflare's free allowance |
| `CHECKS_PER_USER` | 2000 | Text checks per install per day. A long chapter with Auto-Scan takes about 100 |
| `CHECKS_PER_DAY` | 10000 | Text checks per day for everyone together, to cap the Sarvam bill |

All of them reset at 00:00 UTC (5:30 am in India). A portrait that fails is not counted. Every request to Sarvam counts as one text check.

</details>

<details>
<summary><b>Block other websites from using your Worker</b></summary>

<br />

Set `ALLOWED_ORIGIN` in `apps/worker/wrangler.jsonc` to `chrome-extension://YOUR_EXTENSION_ID` and deploy again. The ID is shown on `chrome://extensions`.

</details>

<details>
<summary><b>What it costs</b></summary>

<br />

- **Images:** a new portrait uses about 104 Neurons and an edit about 110. Cloudflare's free 10,000 a day covers roughly 90 to 95 images.
- **Text:** Sarvam bills by the token. Auto-Scan runs the low-cost Prism check first, so most paragraphs go no further.

Your Cloudflare and Sarvam dashboards have the exact figures.

</details>

## Under the hood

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
npm run typecheck
npm test
npm run build
```

## Troubleshooting

<details>
<summary><b>Something not working? Start here</b></summary>

<br />

| Problem | What to do |
| --- | --- |
| "Something went wrong" | The code in brackets says what failed, and the Worker's log has the details (`npx wrangler tail` if it is deployed). If Sarvam rejected the key, check `SARVAM_API_KEY` in `.dev.vars`, or set the secret again if the Worker is deployed. |
| CharViz can't reach the Worker | Make sure step 3 is still running and `VITE_PROXY_URL` is right, then rebuild the extension. |
| Wrangler won't start | Check `node -v`. It needs Node.js 22.19 or newer. |
| Output was flagged | Cloudflare's safety filter stopped the image. Press **Regenerate**, or highlight a different part of the passage. |
| No **Visualize** button | Refresh pages that were open before you loaded the extension. It doesn't run on `file://` pages. |
| An outfit change drew a new person | Bookmark the first portrait before you highlight the change. |

</details>

<br />

<div align="center">

<img src="apps/extension/public/icons/icon128.png" alt="" width="48" />

**Happy reading.**

</div>
