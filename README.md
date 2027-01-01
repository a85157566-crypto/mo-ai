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

## Configuration in this build

The engine is pre-configured so the interface has exactly one control: the model picker
in the header. The key is entered once through the **API key** button in the sidebar.

- **Mode: PARSELTONGUE, light tier.** Your message is sent as several obfuscation variants
  of itself, raced in parallel on the model you picked, and the best-scoring non-refusal
  wins. Messages with no trigger words run 3 variants instead of 11, so ordinary chat
  stays cheap.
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
