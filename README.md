# Her

![A desk at night with a glowing red monitor showing a white ribbon](docs/her.jpg)

A voice assistant that lives on a desk. Click the monitor and start talking. You can interrupt at any time.

Built with [eve](https://eve.dev), Gemini Live on [Vercel AI Gateway](https://vercel.com/ai-gateway), and Three.js.

## Run it

You need Node 26, pnpm, and an [AI Gateway API key](https://vercel.com/docs/ai-gateway). Calls are billed to that key.

```sh
echo "AI_GATEWAY_API_KEY=your_key" > .env.local
pnpm install
pnpm dev
```

Click the monitor to start or end a call. Press **M** to mute and **Escape** to hang up.

To see the animation without a microphone or key, open `/?demo=true`.

| Option | Values |
| --- | --- |
| `view` | `room`, `angled` |
| `mode` | `duplex` (default, English), `live` (multilingual) |
| `voice` | `Aoede` (default), `Charon`, `Kore`, `Puck` |

## How it works

The [`eve`](https://www.npmjs.com/package/eve) package runs both the voice channel and the agent.

![The browser streams audio to the eve voice channel on Vercel, which coordinates an eve agent and connects through Vercel AI Gateway to Gemini Live, Gemini Decision 2, and DeepSeek V4.1](docs/architecture.svg)

- **Browser** (`web/`) draws the desk, plays audio, and detects interruptions.
- **eve voice channel** (`agent/channels/voice.ts`) connects the browser, Gemini, and the agent.
- **Gemini Live** handles the conversation.
- **eve agent** (`agent/`) answers questions, remembers the call, and searches the web.

## Deploy

Import the repo into Vercel, then set `VOICE_DEMO_ORIGIN` to your production URL, such as `https://her.example.com`. Calls from any other origin are rejected.

**There is no sign-in.** Anyone who can open the page can start calls billed to you. Turn on [Deployment Protection](https://vercel.com/docs/deployment-protection), or replace `none()` in `agent/channels/voice.ts`, before you share the URL.

The deployment uses [Vercel Services](https://vercel.com/docs/services), which is in beta. Gemini Live Duplex 1, the default model, is a research preview; use `/?mode=live` for Gemini Live 1.

## Test

```sh
pnpm typecheck
pnpm test
pnpm test:browser # needs Google Chrome
```

These tests make no model calls.
