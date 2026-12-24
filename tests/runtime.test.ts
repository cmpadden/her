import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import type { Delivery } from "eve/sessions";
import { sendTool, sendToolName } from "../agent/lib/conversation.ts";
import type { Profile, ServerEvent } from "../agent/lib/protocol.ts";
import type { ToolResult } from "../agent/lib/reducer.ts";
import { createVoiceRuntime, type AgentSession } from "../agent/lib/runtime.ts";
import type { classifyOverlap, shouldForward } from "../agent/lib/steering.ts";
import { presentTool } from "../agent/lib/web.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

function delivered(text: string, events: unknown[] = [], wait?: Promise<void>) {
  return {
    async *stream() {
      yield* events;
      await wait;
      yield {
        type: "content.completed",
        data: { phase: "reply", kind: "text", partId: "final", value: text },
      };
      yield { type: "turn.settled", data: { outcome: "completed", reply: ["final"] } };
    },
  } as unknown as Delivery;
}

function call(callId: string, message: string, name = sendToolName) {
  return {
    type: "upstream" as const,
    event: {
      type: "tool.call" as const,
      callId,
      name,
      arguments: JSON.stringify({ message }),
    },
  };
}

function userText(item: string, text: string, final = false) {
  return {
    type: "upstream" as const,
    event: { type: "user.text" as const, item, text, final },
  };
}

function setup(
  send: AgentSession["send"],
  opts?: {
    profile?: Profile;
    classifyOverlap?: typeof classifyOverlap;
    shouldForward?: typeof shouldForward;
    present?: typeof presentTool;
  },
) {
  const session = {
    send: mock.fn(send),
    cancel: mock.fn(async () => {}),
    end: mock.fn(async () => {}),
  };
  const replies: Array<{ id: string } & ToolResult> = [];
  const clientEvents: ServerEvent[] = [];
  const agentEvents: Array<Extract<ServerEvent, { type: "agent" }>> = [];
  const written: string[] = [];
  const runtime = createVoiceRuntime({
    config: { profile: opts?.profile ?? "relay" },
    session,
    sendClientEvent(event) {
      clientEvents.push(event);
      if (event.type === "agent") agentEvents.push(event);
      if (event.type === "utterance.text") {
        const start = clientEvents.find(
          (e) => e.type === "utterance.start" && e.id === event.id && e.written,
        );
        if (start) written.push(event.text);
      }
    },
    sendClientAudio() {},
    sendToolResult(callId, _name, result) {
      replies.push({ id: callId, ...result });
    },
    presentTool: opts?.present ?? presentTool,
    classifyOverlap: opts?.classifyOverlap,
    shouldForward: opts?.shouldForward,
  });
  return { runtime, session, replies, clientEvents, agentEvents, written };
}

test("send relays context, preferences, actions and short replies without rewriting references", async () => {
  assert.equal(sendTool("relay").name, "send");
  assert.deepEqual(sendTool("relay").parameters.required, ["message"]);
  const messages = [
    "I'm traveling to Japan next month.",
    "We both like sushi.",
    "Find us somewhere nice.",
    "What about the second one?",
    "Book it.",
    "Yes, Friday works.",
    "Actually, make that Saturday.",
    "Cancel the reservation.",
  ];
  const { runtime, session, replies } = setup(async (message) => delivered(`Received: ${message}`));
  for (const [index, text] of messages.entries()) {
    runtime.dispatch(userText(`input-${index}`, text));
    runtime.dispatch(call(`call-${index}`, text));
    await flush();
  }
  assert.deepEqual(
    session.send.mock.calls.map((c) => c.arguments[0]),
    messages,
  );
  assert.deepEqual(
    replies.map((r) => r.id),
    messages.map((_, i) => `call-${i}`),
  );
  runtime.close();
});

test("one generic function passes follow-ups to one session without echoing tool results or narration", async () => {
  const { runtime, session, replies, agentEvents } = setup(async (text) =>
    delivered(text === "Again?" ? "As before" : "Yes", [
      { type: "call.requested", data: { callId: "t", capability: { name: "a_future_tool" } } },
      { type: "call.settled", data: { callId: "t", outcome: "completed", output: { internal: "hidden" } } },
      { type: "content.completed", data: { phase: "narration", kind: "text", value: "working" } },
    ]),
  );
  runtime.dispatch(call("a", "  Can you help? "));
  runtime.dispatch(call("a", "duplicate"));
  await flush();
  runtime.dispatch(call("b", "Again?"));
  await flush();
  assert.deepEqual(
    session.send.mock.calls.map((c) => c.arguments),
    [
      ["Can you help?", "a", false],
      ["Again?", "b", false],
    ],
  );
  assert.deepEqual(replies, [
    { id: "a", answer: "Yes" },
    { id: "b", answer: "As before" },
  ]);
  assert.deepEqual(
    agentEvents.map((e) => e.state),
    ["working", "done", "working", "done"],
  );
  assert.equal(session.end.mock.callCount(), 0);
  runtime.close();
  runtime.close();
  await flush();
  assert.equal(session.end.mock.callCount(), 1);
});

test("steers before old work finishes, settling each Gemini call once and suppressing stale speech", async () => {
  const old = deferred<void>();
  const { runtime, session, replies } = setup(async (text) =>
    delivered(text, [], text === "old" ? old.promise : undefined),
  );
  runtime.dispatch(call("a", "old"));
  await flush();
  runtime.dispatch(call("b", "correction"));
  await flush();
  old.resolve();
  await flush();
  assert.deepEqual(replies, [
    { id: "a", cancelled: true },
    { id: "b", answer: "correction" },
  ]);
  assert.equal(session.cancel.mock.callCount(), 0);
});

test("a missed send preserves context and short answers without treating them as approvals", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const decisions: [string, boolean][] = [];
  const { runtime, session } = setup(
    async (text) => delivered(text === "We like sushi." ? "Should I suggest a restaurant?" : "Got it."),
    {
      profile: "front",
      shouldForward: async (words, _signal, asked = false) => {
        decisions.push([words, asked]);
        return words !== "Mm-hmm.";
      },
    },
  );
  for (const [index, text] of ["We like sushi.", "Yes.", "Mm-hmm."].entries()) {
    runtime.dispatch(userText(`turn-${index}`, text, true));
    await flush();
  }
  assert.deepEqual(decisions, [
    ["We like sushi.", false],
    ["Yes.", true],
    ["Mm-hmm.", false],
  ]);
  assert.deepEqual(
    session.send.mock.calls.map((c) => c.arguments),
    [
      ["We like sushi.", "speech:turn-0", false],
      ["Yes.", "speech:turn-1", false],
    ],
  );
  runtime.close();
});

test("a new send beats a late decision, without replaying the correction", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const verdict = deferred<"steer">();
  const { runtime, session, replies } = setup(async (text) => delivered(text), {
    profile: "front",
    classifyOverlap: () => verdict.promise,
  });
  runtime.dispatch(userText("1", "Friday"));
  runtime.dispatch(call("a", "Friday"));
  runtime.dispatch(userText("2", "Saturday"));
  await flush();
  t.mock.timers.tick(850);
  runtime.dispatch(call("b", "Saturday"));
  verdict.resolve("steer");
  await flush();
  assert.equal(session.send.mock.callCount(), 2);
  assert.deepEqual(replies, [
    { id: "a", cancelled: true },
    { id: "b", answer: "Saturday" },
  ]);
});

test("explicit cancellation stops work and doesn't end the session", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const wait = deferred<void>();
  const { runtime, replies, session } = setup(async () => delivered("stale", [], wait.promise), {
    profile: "front",
    classifyOverlap: async () => "cancel",
  });
  runtime.dispatch(call("a", "go"));
  await flush();
  runtime.dispatch(userText("new", "Cancel that."));
  t.mock.timers.tick(850);
  wait.resolve();
  await flush();
  assert.deepEqual(replies, [{ id: "a", cancelled: true }]);
  assert.equal(session.cancel.mock.callCount(), 1);
  assert.equal(session.end.mock.callCount(), 0);
});

test("only the reply to an ordinary eve question is sent as a possible interaction answer", async () => {
  const question = { kind: "question", prompt: "Which day?", options: [{ label: "Friday" }] };
  const { runtime, replies, session } = setup(async (text) =>
    text === "help"
      ? ({
          async *stream() {
            yield { type: "interaction.opened", data: { request: question } };
          },
        } as unknown as Delivery)
      : delivered("ok"),
  );
  for (const text of ["help", "Friday", "1"]) {
    runtime.dispatch(call(text, text));
    await flush();
  }
  assert.deepEqual(replies[0], { id: "help", answer: "Which day? Friday" });
  assert.deepEqual(
    session.send.mock.calls.map((c) => c.arguments[2]),
    [false, true, false],
  );
});

test("a sign-in or approval stays out of speech and cannot be answered by the model", async () => {
  for (const kind of ["approval", "sign-in", "budget"]) {
    const { runtime, session, replies } = setup(async () =>
      delivered("not for speech", [
        { type: "interaction.opened", data: { request: { kind, prompt: "secret" } } },
      ]),
    );
    runtime.dispatch(call("a", "do it"));
    await flush();
    assert.equal(session.cancel.mock.callCount(), 1);
    assert.match(JSON.stringify(replies), /error/);
    assert.doesNotMatch(JSON.stringify(replies), /secret|not for speech/);
  }
});

test("only links to evidence from successful, explicitly presented tool calls", async () => {
  const url = "https://example.com/";
  const { runtime, agentEvents, replies } = setup(async (text) =>
    delivered(text, [
      { type: "call.requested", data: { callId: "t", capability: { name: "web_search" } } },
      {
        type: "call.settled",
        data: {
          callId: "t",
          outcome: "completed",
          output: { results: [{ url }, { url: "https://example.org/" }] },
        },
      },
    ]),
  );
  runtime.dispatch(call("a", `Read ${url}\n${url}`));
  await flush();
  assert.equal(agentEvents.at(-2)?.label, "Searching…");
  assert.equal(agentEvents.at(-1)?.source, url);
  // Trailing source URL stripped from spoken answer.
  assert.deepEqual(replies[0], { id: "a", answer: `Read ${url}` });
  runtime.dispatch(call("b", "Read https://other.example/"));
  await flush();
  assert.equal(agentEvents.at(-1)?.source, undefined);
});

test("ending a call waits for admission before cleanup and never speaks a late reply", async () => {
  const pending = deferred<Delivery>();
  const { runtime, session, replies } = setup(() => pending.promise);
  runtime.dispatch(call("a", "hi"));
  await flush();
  runtime.close();
  assert.equal(session.end.mock.callCount(), 0);
  pending.resolve(delivered("too late"));
  await flush();
  assert.equal(session.end.mock.callCount(), 1);
  assert.deepEqual(replies, []);
});

test("runtime mailbox queues re-entrant dispatches in FIFO order without corrupting state", () => {
  const seen: string[] = [];
  let runtime!: ReturnType<typeof createVoiceRuntime>;
  runtime = createVoiceRuntime({
    config: { profile: "relay" },
    session: {
      send: async () => delivered("ok"),
      cancel: async () => {},
      end: async () => {},
    },
    sendClientEvent(event) {
      seen.push(event.type);
      // Re-entrantly dispatch a playhead event while handling utterance.end.
      if (event.type === "utterance.end") {
        runtime.dispatch({ type: "client", event: { type: "playhead", id: event.id, sample: event.samples, done: true } });
      }
    },
    sendClientAudio() {},
    sendToolResult() {},
  });

  runtime.dispatch({ type: "upstream", event: { type: "ready" } });
  runtime.dispatch({ type: "upstream", event: { type: "speech.start", segment: 1 } });
  runtime.dispatch({ type: "upstream", event: { type: "speech.audio", segment: 1, pcm: new Uint8Array(400), voiced: true } });
  runtime.dispatch({ type: "upstream", event: { type: "speech.end", segment: 1, reason: "done" } });

  assert.deepEqual(seen, ["ready", "utterance.start", "utterance.end"]);
  assert.equal(runtime.state.utterances.get(1)?.heard, 200);
});

test("relay runtime writes unclaimed answer once grace expires and floor is free", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { runtime, written, replies } = setup(async () => delivered("Confirmed by eve"), {
    profile: "relay",
    shouldForward: async () => true,
  });
  runtime.dispatch(userText("tr-1", "Confirm it", true));
  t.mock.timers.tick(250);
  await flush();
  assert.deepEqual(written, []);
  t.mock.timers.tick(1800);
  assert.deepEqual(written, ["Confirmed by eve"]);
  assert.deepEqual(replies, []);
});
