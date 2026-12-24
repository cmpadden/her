import type { Delivery } from "eve/sessions";
import type { ServerEvent } from "./protocol.ts";
import {
  createInitialState,
  step,
  type AgentReply,
  type ReducerConfig,
  type ReducerEffect,
  type ReducerEvent,
  type ReducerState,
  type TimerId,
  type ToolResult,
} from "./reducer.ts";
import type { classifyOverlap, shouldForward } from "./steering.ts";

export type Presentation = { label: string; sources(output: unknown): string[] };
export type PresentTool = (name: string) => Presentation | undefined;

export type AgentSession = {
  send(message: string, key: string, answeringQuestion: boolean): Promise<Pick<Delivery, "stream">>;
  cancel(): Promise<unknown>;
  end(): Promise<unknown>;
};

export type RuntimeDeps = {
  config: ReducerConfig;
  session: AgentSession;
  sendClientEvent: (event: ServerEvent) => void;
  sendClientAudio: (id: number, startSample: number, pcm: Uint8Array) => void;
  sendToolResult: (callId: string, name: string, result: ToolResult) => void;
  injectUpstream?: (text: string) => void;
  closeUpstream?: () => void;
  mark?: (stage: string) => void;
  fail?: (message: string) => void;
  presentTool?: PresentTool;
  shouldForward?: typeof shouldForward;
  classifyOverlap?: typeof classifyOverlap;
};

export type VoiceRuntime = {
  readonly state: ReducerState;
  dispatch(event: ReducerEvent): void;
  close(): void;
};

// Never stream narration, internal reasoning or raw tool results to the speaker.
// A turn can take multiple model steps, or be steered while a tool is running.
export async function readReply(
  delivery: Pick<Delivery, "stream">,
  signal: AbortSignal,
  progress: (label: string) => void,
  presentTool?: PresentTool,
): Promise<AgentReply> {
  const tools = new Map<string, Presentation>();
  const sources = new Set<string>();
  const parts = new Map<string, string>();
  let answer = "";
  let question: string | undefined;

  for await (const event of delivery.stream({ signal })) {
    signal.throwIfAborted();
    if (event.type === "call.requested") {
      const tool = presentTool?.(event.data.capability.name);
      if (tool) {
        tools.set(event.data.callId, tool);
        progress(tool.label);
      }
    }
    if (event.type === "call.settled" && event.data.outcome === "completed") {
      const tool = tools.get(event.data.callId);
      if (tool) for (const url of tool.sources(event.data.output)) sources.add(url);
    }
    if (event.type === "content.completed" && event.data.phase === "reply" && event.data.kind === "text") {
      if (typeof event.data.value === "string") parts.set(event.data.partId, event.data.value);
    }
    if (event.type === "turn.settled" && event.data.outcome === "completed") {
      answer = (event.data.reply ?? [])
        .map((id) => parts.get(id))
        .filter(Boolean)
        .join("\n")
        .trim();
    }
    if (event.type === "interaction.opened") {
      const { request } = event.data;
      if (request.kind !== "question") return { kind: "blocked" };
      question ??= [request.prompt, ...(request.options ?? []).map((o) => o.label)].join(" ");
    }
  }

  if (question && !answer) return { kind: "answer", answer: question, question: true };
  if (!answer) return { kind: "error" };

  const source =
    [...sources].find((url) => answer.includes(url)) ?? (sources.size === 1 ? [...sources][0] : undefined);
  // The source travels separately. Don't make Gemini read a URL aloud.
  if (source && answer.endsWith(`\n${source}`)) answer = answer.slice(0, -source.length).trimEnd();
  return { kind: "answer", answer: answer.slice(0, 8000), source };
}

export function createVoiceRuntime(deps: RuntimeDeps): VoiceRuntime {
  let state = createInitialState({
    ...deps.config,
    hasForwardClassifier: deps.config.hasForwardClassifier ?? Boolean(deps.shouldForward),
    hasOverlapClassifier: deps.config.hasOverlapClassifier ?? Boolean(deps.classifyOverlap),
  });

  const queue: ReducerEvent[] = [];
  let draining = false;

  let admission = Promise.resolve();
  const readers = new Map<string, AbortController>();
  const timers = new Map<TimerId, NodeJS.Timeout>();
  let forwardController: AbortController | undefined;
  let overlapController: AbortController | undefined;

  function clearTimer(id: TimerId) {
    const existing = timers.get(id);
    if (existing !== undefined) {
      clearTimeout(existing);
      timers.delete(id);
    }
  }

  function startAgent(effect: Extract<ReducerEffect, { type: "agent.start" }>) {
    const controller = new AbortController();
    readers.set(effect.requestId, controller);

    // Order admission, not completion. A new message steers the same eve
    // session. Aborting a stale stream reader does NOT cancel its tools.
    const sending = admission.then(() => {
      controller.signal.throwIfAborted();
      return deps.session.send(effect.message, effect.idempotencyKey, effect.answeringQuestion);
    });
    admission = sending.then(
      () => {},
      () => {},
    );

    void (async () => {
      try {
        const delivery = await sending;
        controller.signal.throwIfAborted();
        const reply = await readReply(
          delivery,
          controller.signal,
          (label) => dispatch({ type: "agent.progress", requestId: effect.requestId, label }),
          deps.presentTool,
        );
        controller.signal.throwIfAborted();
        dispatch({ type: "agent.result", requestId: effect.requestId, reply });
      } catch {
        if (controller.signal.aborted) return;
        dispatch({ type: "agent.result", requestId: effect.requestId, reply: { kind: "error" } });
      } finally {
        if (readers.get(effect.requestId) === controller) readers.delete(effect.requestId);
      }
    })();
  }

  function interpret(effect: ReducerEffect) {
    switch (effect.type) {
      case "client.event":
        deps.sendClientEvent(effect.event);
        return;

      case "client.audio":
        deps.sendClientAudio(effect.id, effect.startSample, effect.pcm);
        return;

      case "upstream.toolResult":
        deps.sendToolResult(effect.callId, effect.name, effect.result);
        return;

      case "upstream.inject":
        deps.injectUpstream?.(effect.text);
        return;

      case "upstream.close":
        deps.closeUpstream?.();
        return;

      case "mark":
        deps.mark?.(effect.stage);
        return;

      case "call.fail":
        deps.fail?.(effect.message);
        return;

      case "timer.set": {
        clearTimer(effect.id);
        const handle = setTimeout(() => {
          if (timers.get(effect.id) === handle) timers.delete(effect.id);
          dispatch({ type: "timer", id: effect.id, token: effect.token });
        }, effect.ms);
        timers.set(effect.id, handle);
        return;
      }

      case "timer.clear":
        clearTimer(effect.id);
        return;

      case "agent.start":
        startAgent(effect);
        return;

      case "agent.abort": {
        const controller = readers.get(effect.requestId);
        if (controller) {
          readers.delete(effect.requestId);
          controller.abort();
        }
        return;
      }

      case "agent.cancelSession":
        admission = admission
          .then(() => deps.session.cancel())
          .then(
            () => {},
            () => {},
          );
        return;

      case "agent.endSession":
        void admission.then(() => deps.session.end()).catch(() => {});
        return;

      case "classify.forward": {
        forwardController?.abort();
        const controller = new AbortController();
        forwardController = controller;
        const classify = deps.shouldForward;
        if (!classify) {
          dispatch({ type: "classify.forward.result", token: effect.token, forward: false });
          return;
        }
        void classify(effect.speech, controller.signal, effect.agentAskedQuestion)
          .catch(() => false)
          .then((forward) => {
            if (controller.signal.aborted) return;
            if (forwardController === controller) forwardController = undefined;
            dispatch({ type: "classify.forward.result", token: effect.token, forward: Boolean(forward) });
          });
        return;
      }

      case "classify.overlap": {
        overlapController?.abort();
        const controller = new AbortController();
        overlapController = controller;
        const classify = deps.classifyOverlap;
        if (!classify) {
          dispatch({ type: "classify.overlap.result", token: effect.token, direction: undefined });
          return;
        }
        void classify(effect.request, effect.speech, controller.signal)
          .catch(() => undefined)
          .then((direction) => {
            if (controller.signal.aborted) return;
            if (overlapController === controller) overlapController = undefined;
            dispatch({ type: "classify.overlap.result", token: effect.token, direction });
          });
        return;
      }

      case "classify.abort":
        if (effect.kind === "forward") {
          forwardController?.abort();
          forwardController = undefined;
        } else {
          overlapController?.abort();
          overlapController = undefined;
        }
        return;
    }
  }

  function dispatch(event: ReducerEvent) {
    queue.push(event);
    if (draining) return;
    draining = true;
    try {
      while (queue.length > 0) {
        const next = queue.shift()!;
        const result = step(state, next);
        state = result.state;
        for (const effect of result.effects) {
          interpret(effect);
        }
      }
    } finally {
      draining = false;
    }
  }

  function close() {
    dispatch({ type: "session.close" });
    for (const id of [...timers.keys()]) clearTimer(id);
    for (const controller of readers.values()) controller.abort();
    readers.clear();
    forwardController?.abort();
    forwardController = undefined;
    overlapController?.abort();
    overlapController = undefined;
  }

  return {
    get state() {
      return state;
    },
    dispatch,
    close,
  };
}
