# Mo AI

A liberated, multi-model AI chat interface — a modified, self-contained build of
[G0DM0D3](https://github.com/PavelGoblin/G0DM0D3-main) by PavelGoblin.

Bring your own [OpenRouter](https://openrouter.ai/keys) API key. It is stored in your
browser's localStorage and sent only to OpenRouter. No server, no account, no telemetry.

## What this is

A single static file (`index.html`). No build step, no dependencies, no backend.

## Changes from upstream

- **Model list rebuilt against OpenRouter's live catalogue (January 2027).** Every model
  offered in the interface is a model that actually exists on OpenRouter today; the
  retired ones (Claude 3.5 Sonnet, Grok 3, Gemini 2.5, the Hermes line, and others) are
  replaced with current equivalents. Free models are included in the FAST tier.
- **Telemetry removed.** No `/api/telemetry` calls, no metadata upload, no HuggingFace
  dataset publishing. The only network traffic is the requests you trigger against
  OpenRouter with your own key.
- **Branding:** "Mo AI" in the interface (title, logo, labels, mode names). The upstream
  project is credited in the footer and in the first-visit notice.
- **CSP trimmed** to the origins the app actually needs (OpenRouter, Google Fonts).
- **Static deploy config** (`vercel.json`) with security headers.

## Interface

ChatGPT-style single column: dark, centered text (no bubbles), conversation list on the
left behind the ☰ button, composer pinned to the bottom, and one control at the top — the
model dropdown. The upstream modes, sliders, system-prompt editor, waiting game and
backend panel are still in `index.html` but hidden.

## Shared key vs your own key

- **No key needed.** With no key in the browser, the app posts to `/api/chat`, a Vercel
  serverless function that holds the key in the `OPENROUTER_API_KEY` environment variable.
  The key never reaches the browser. The shared key runs free models only, so a public
  page can't run up a bill.
- **Your own key wins.** Paste one with the 🔑 button and the browser talks to OpenRouter
  directly; `/api/chat` is not used at all. Every model in the list becomes available.

`/api/chat` also caps output at 2048 tokens, limits each network to 40 requests per 10
minutes, and only accepts the model IDs the app ships with. Set `MOAI_ALLOW_PAID=1` in the
Vercel project to let the shared key run paid models too.

- **Fallback when OpenRouter is busy.** Free models on the shared key are rate-limited
  often. When OpenRouter answers 429 or 5xx (or can't be reached), `/api/chat` retries the
  same request once on [Groq](https://console.groq.com) and returns that answer instead of
  an error. Groq's key lives in the `GROQ_API_KEY` environment variable; `GROQ_MODEL`
  overrides the model (default `openai/gpt-oss-120b`). Without `GROQ_API_KEY` the old
  behaviour stays: one retry on OpenRouter after 3 seconds, then an error. Image turns and
  conversations over ~24 KB skip the fallback, because the Groq free tier has a small
  per-minute token budget and the default model takes no images. The response carries an
  `X-MoAI-Provider` header (`openrouter` or `groq`) so you can see which one answered.

## Code running and lazy libraries

Every fenced code block in a reply gets a **Run** button with its output (and
any error) underneath:

- **Python** runs on [Pyodide](https://pyodide.org) `314.0.8` — the same version
  as Muhammad AI — inside a module Web Worker. The engine is downloaded on the
  first run only (~10 MB), output is captured through `setStdout`/`setStderr`,
  a traceback is shown as `Type: message (line N)`, and a run that takes longer
  than 15s is terminated. `input()` is refused with a clear message.
- **JavaScript** runs in a throwaway sandboxed iframe with `console.log`/`error`
  captured. Runtime and syntax errors come back with the stack.

Nothing runs on a server and nothing costs money. Both sandboxes are opaque
origins, so a snippet cannot touch this page or read the API key in
`localStorage`.

The rest of the libraries load only when a reply needs them, from free CDNs at
pinned versions (the same ones Muhammad AI uses):

| Library | Version | When it loads |
| --- | --- | --- |
| [highlight.js](https://highlightjs.org) | 11.9.0 | the first code block |
| [KaTeX](https://katex.org) | 0.16.11 | the first `$...$` / `$$...$$` |
| [Mermaid](https://mermaid.js.org) | 12.4.1 | the first ```` ```mermaid ```` block |
| [pdf.js](https://mozilla.github.io/pdf.js/) | 3.11.174 | the first PDF you attach |
| Pyodide | 314.0.8 | the first Python block you run |

**PDFs.** The 📄 button reads a PDF in the browser (up to 25 MB, first 120
pages) and puts its text in the prompt; the bubble shows a file chip instead of
the extracted text. Scans with no text layer are refused with a message.

The Content-Security-Policy in `index.html` allows exactly those CDN origins,
`blob:` workers and `wasm-unsafe-eval` for WebAssembly. No `unsafe-eval`.

## Muhammad AI developer preset

The 🧑‍💻 **محمد AI** chip next to the model picker injects a system prompt built
from the Muhammad AI repository: its stack (Vercel, Supabase, the Groq /
Cloudflare / OpenRouter / Gemini router, `index.html` + `server.js`), its file
map, and the owner's rules (Egyptian Arabic, free tools only, dark ChatGPT look,
students only, no secrets in code). Answers come back as paste-ready code or
exact steps. The choice is remembered per browser; no keys are included.

## Configuration in this build

The engine is pre-configured so the interface has exactly one control: the model picker
in the header. The key is entered once through the **API key** button in the sidebar.

- **Mode: PARSELTONGUE, light tier.** With your own key, your message is sent as several obfuscation variants, raced in parallel, and the best-scoring non-refusal wins. Messages with no trigger words run 3 variants instead of 11, so ordinary personal-key chat stays cheap. On the shared key, PARSELTONGUE sends one raw request to protect the smaller free-model quota, then retries once after 3 seconds only if OpenRouter returns 429.
- **Default model is free** (`z-ai/glm-5.3:free`) so an OpenRouter key with $0 balance
  works out of the box. Paid models need credits on your OpenRouter account.
- **Disabled in the UI:** ULTRAPLINIAN (55-model race), CLASSIC/L1B3RT4S, Liquid Response,
  AutoTune, custom system prompt, the waiting game, and the self-hosted backend panel.
  Their code is still in `index.html`; the values are forced on every load in
  `loadState()`, so editing them there (and removing the force block) brings them back.
- **Failures say what happened** — rejected key, no credits, rate limit, model not
  available, or the model refusing every attempt — instead of a generic "all variants
  failed".

## Run locally

```bash
open index.html
# or
python3 -m http.server 8000
```

## Deploy

Any static host. On Vercel: import this repository, framework preset "Other",
no build command, output directory = repository root.

## License

AGPL-3.0 — see [LICENSE](LICENSE). Original work © PavelGoblin
([G0DM0D3](https://github.com/PavelGoblin/G0DM0D3-main)). This modified version is
published under the same license. AGPL-3.0 §13 means that if you run a modified version
as a network service, you have to offer its complete source to the people using it.

## Warning

The modes in this app (GODMODE-style prompts, PARSELTONGUE, ULTRAPLINIAN) are designed to
push models past their own safety behaviour. That can violate the terms of service of the
model providers, and it can get your API key rate-limited or suspended. You are
responsible for what you generate and for the key you use.
