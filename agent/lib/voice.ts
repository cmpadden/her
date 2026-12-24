import { randomUUID } from "node:crypto";
import { defineChannel, WS } from "eve/channels";
import { type AuthFn, localDev, routeAuth } from "eve/channels/auth";
import { WebSocket } from "ws";
import { sessionConfig } from "./conversation.ts";
import {
  decodeMicFrame,
  encodeAudioFrame,
  frameMic,
  modes,
  parseClientEvent,
  protocolVersion,
  voices,
  type Mode,
  type ServerEvent,
} from "./protocol.ts";
import { createVoiceRuntime, type PresentTool } from "./runtime.ts";
import type { classifyOverlap, shouldForward } from "./steering.ts";
import { createUpstreamAdapter, type UpstreamEvent } from "./upstream.ts";

const idleMs = 90_000;
const callMs = 10 * 60_000;
const maxUpstreamQueue = 20; // ~400 ms of 20 ms mic frames
const upstreamHighWater = 32_000;
const upstreamStallMs = 6_000;
const maxClientTextBytes = 16_384;

// A small per-instance burst limit in addition to the time and lookup caps.
// Deployment-wide quotas belong at the firewall / Gateway, not in this map.
const starts = new Map<string, number[]>();
function admit(ip: string) {
  const now = Date.now();
  const recent = (starts.get(ip) ?? []).filter((t) => now - t < 60_000);
  if (recent.length >= 8) return false;
  if (starts.size >= 2048) starts.delete(starts.keys().next().value!);
  starts.set(ip, [...recent, now]);
  return true;
}

type VoiceOptions = {
  auth: AuthFn<Request>;
  origin: () => string | undefined;
  presentTool?: PresentTool;
  classifyOverlap?: typeof classifyOverlap;
  shouldForward?: typeof shouldForward;
};

export function voiceChannel(options: VoiceOptions) {
  return defineChannel({
    audience: () => "private",
    routes: [
      WS("/eve/v1/voice", async (request, { from, requestIp }) => {
        const url = new URL(request.url);
        const origin = request.headers.get("origin");
        const host = request.headers.get("host");
        const local = process.env.EVE_DEV === "1";
        const sameOrigin = origin === `https://${host}` || (local && origin === `http://${host}`);
        const allowed = sameOrigin && (local || origin === options.origin());
        const verified = allowed ? await routeAuth(request, [local ? localDev() : options.auth]) : null;
        const denied = verified instanceof Response;
        const auth = denied ? null : verified;

        const version = url.searchParams.get("v");
        const mode: Mode = url.searchParams.get("mode") === "live" ? "live" : "duplex";
        const adapter = createUpstreamAdapter(mode);
        const profile = adapter.capabilities.profile;
        const voice = voices.find((v) => v === url.searchParams.get("voice")) ?? voices[0];

        const upstreamQueue: Uint8Array[] = [];
        let upstreamDrain: NodeJS.Timeout | undefined;
        let lastUpstreamProgress = performance.now();
        let adapterTimer: NodeJS.Timeout | undefined;

        let upstream: WebSocket | undefined;
        let send: (data: string | Buffer) => void;
        let close: () => void;
        let ending = false;
        let closed = false;
        let idle: NodeJS.Timeout | undefined;
        let limit: NodeJS.Timeout | undefined;

        // Vercel correlates these markers with the WebSocket invocation. No
        // transcripts, prompts, tool arguments, URLs or caller IDs in the logs.
        const started = performance.now();
        function mark(stage: string) {
          console.info("voice", { mode, stage, ms: Math.round(performance.now() - started) });
        }

        function emit(event: ServerEvent) {
          if (!closed) send(JSON.stringify(event));
        }

        function clearUpstreamQueue() {
          upstreamQueue.length = 0;
          if (upstreamDrain) {
            clearInterval(upstreamDrain);
            upstreamDrain = undefined;
          }
        }

        function drainUpstream() {
          if (closed || ending || !upstream || upstream.readyState !== WebSocket.OPEN) {
            clearUpstreamQueue();
            return;
          }
          while (upstreamQueue.length > 0 && upstream.bufferedAmount <= upstreamHighWater) {
            const pcm = upstreamQueue.shift()!;
            upstream.send(JSON.stringify(adapter.commands.audio(pcm)));
            lastUpstreamProgress = performance.now();
          }
          if (upstreamQueue.length > 0) {
            if (performance.now() - lastUpstreamProgress > upstreamStallMs) {
              fail("Connection too slow to stream audio. Please reconnect.");
              return;
            }
            if (!upstreamDrain) {
              upstreamDrain = setInterval(drainUpstream, 20);
            }
          } else if (upstreamDrain) {
            clearInterval(upstreamDrain);
            upstreamDrain = undefined;
          }
        }

        const session = from(randomUUID());
        const runtime = createVoiceRuntime({
          config: { profile },
          session: {
            send: (message, idempotencyKey, answeringQuestion) =>
              session.send(message, {
                auth,
                idempotencyKey,
                turnPolicy: "steer",
                // eve can match a message like "1" to an approval. Only allow
                // typed answers for ordinary questions we have actually seen.
                answerText: answeringQuestion ? message : "[voice message, not an interaction answer]",
              }),
            cancel: () => session.cancel(),
            end: () => session.end(),
          },
          sendClientEvent: emit,
          sendClientAudio(id, startSample, pcm) {
            if (closed || ending) return;
            const frame = encodeAudioFrame(id, startSample, pcm);
            send(Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength));
          },
          sendToolResult(callId, name, result) {
            if (upstream?.readyState !== WebSocket.OPEN) return;
            upstream.send(JSON.stringify(adapter.commands.toolResult(callId, name, result)));
          },
          injectUpstream: adapter.commands.inject
            ? (text) => {
                if (upstream?.readyState !== WebSocket.OPEN) return;
                for (const frame of adapter.commands.inject!(text)) {
                  upstream.send(JSON.stringify(frame));
                }
              }
            : undefined,
          closeUpstream() {
            upstream?.close();
          },
          mark,
          fail,
          presentTool: options.presentTool,
          shouldForward: options.shouldForward,
          classifyOverlap: options.classifyOverlap,
        });

        function cleanup() {
          if (closed) return;
          closed = true;
          clearUpstreamQueue();
          clearTimeout(adapterTimer);
          adapterTimer = undefined;
          clearTimeout(idle);
          clearTimeout(limit);
          runtime.close();
          upstream?.close();
        }

        function fail(message: string) {
          if (closed || ending) return;
          emit({ type: "error", message });
          close();
        }

        function finish() {
          if (closed || ending) return;
          ending = true;
          runtime.dispatch({ type: "client", event: { type: "end" } });
          close();
        }

        function trackUpstreamActivity(event: UpstreamEvent) {
          if (event.type === "ready") {
            lastUpstreamProgress = performance.now();
            clearTimeout(idle);
            idle = setTimeout(() => fail("Call ended after 90 seconds without speech."), idleMs);
            return;
          }
          if (
            (event.type === "user.speech" && event.phase === "start") ||
            event.type === "user.text" ||
            event.type === "speech.start" ||
            event.type === "speech.text" ||
            event.type === "speech.audio"
          ) {
            idle?.refresh();
          }
        }

        function feedUpstream(event: UpstreamEvent) {
          if (closed || ending) return;
          trackUpstreamActivity(event);
          runtime.dispatch({ type: "upstream", event });
        }

        function syncAdapterTimer() {
          clearTimeout(adapterTimer);
          adapterTimer = undefined;
          if (closed || ending) return;
          const deadline = adapter.nextDeadline();
          if (deadline === null) return;
          const wait = Math.max(0, Math.ceil(deadline - performance.now()));
          adapterTimer = setTimeout(() => {
            adapterTimer = undefined;
            if (closed || ending) return;
            for (const event of adapter.flush(performance.now())) {
              if (closed || ending) break;
              feedUpstream(event);
            }
            syncAdapterTimer();
          }, wait);
        }

        return {
          async open(peer) {
            send = (data) => peer.send(data);
            close = () => {
              if (closed) return;
              cleanup();
              peer.close();
            };
            if (denied) return fail("Sign in before starting a call.");
            if (!allowed) return fail("Voice is disabled for this origin. Check the server configuration.");
            if (!local && !admit(requestIp ?? "unknown"))
              return fail("Too many calls. Try again in a minute.");
            if (version !== String(protocolVersion))
              return fail("This page is out of date. Reload to start a conversation.");

            limit = setTimeout(
              () => fail("The call reached its 10 minute limit. Start a new call to continue."),
              callMs,
            );
            idle = setTimeout(() => fail("Gemini took too long to connect. Try again."), 15_000);

            try {
              const { gateway } = await import("ai");
              const model = gateway.experimental_realtime(modes[mode].model);
              const config = await model.getServerWebSocketConfig!();
              if (closed || ending) return;
              const socket = (upstream = new WebSocket(config.url, {
                headers: config.headers,
                perMessageDeflate: false,
                handshakeTimeout: 10_000,
              }));
              socket.on("open", () => {
                socket.send(JSON.stringify(adapter.commands.sessionUpdate(sessionConfig(profile, voice))));
              });
              socket.on("message", (data) => {
                if (closed || ending) return;
                try {
                  const now = performance.now();
                  const parsed = model.parseServerEvent(JSON.parse(data.toString()));
                  for (const raw of Array.isArray(parsed) ? parsed : [parsed]) {
                    if (closed || ending) break;
                    for (const event of adapter.push(raw, now)) {
                      if (closed || ending) break;
                      feedUpstream(event);
                    }
                  }
                  syncAdapterTimer();
                } catch {
                  fail("The audio stream was interrupted. Try again.");
                }
              });
              socket.on("error", () =>
                fail("Couldn’t reach AI Gateway. Check your connection and server credentials."),
              );
              socket.on("close", () => fail("Gemini disconnected. Start another call to continue."));
            } catch {
              fail("AI Gateway isn’t configured. Set AI_GATEWAY_API_KEY or refresh VERCEL_OIDC_TOKEN.");
            }
          },
          message(_peer, message) {
            if (closed || ending) return;
            const bytes = message.uint8Array();
            if (bytes[0] === frameMic) {
              const mic = decodeMicFrame(bytes);
              if (!mic || !runtime.state.ready || !upstream || upstream.readyState !== WebSocket.OPEN) return;
              if (upstreamQueue.length >= maxUpstreamQueue) upstreamQueue.shift();
              upstreamQueue.push(mic.pcm.slice());
              drainUpstream();
              return;
            }
            if (bytes.byteLength > maxClientTextBytes) return;
            const event = parseClientEvent(message.text());
            if (!event) return;
            if (event.type === "end") {
              finish();
              return;
            }
            runtime.dispatch({ type: "client", event });
          },
          close: cleanup,
          error: cleanup,
        };
      }),
    ],
  });
}
