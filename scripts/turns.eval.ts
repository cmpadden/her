// Copied to an isolated eve eval project by benchmark-agent.ts. Never stub the web tools.
import { defineEval } from "eve/evals";
import { equals } from "eve/evals/expect";
import { usage } from "eve/events";
import { presentTool, publicUrl } from "../agent/lib/web.ts";

const cases = [
  { name: "nba", message: "Who won the 2026 NBA Finals?", tool: "web_search", expected: /\bKnicks\b/i },
  { name: "misheard", message: "Who on the 2026 NBA Finals", tool: "web_search", expected: /\bKnicks\b/i },
  {
    name: "nfl",
    message: "Who won Super Bowl LX in February 2026?",
    tool: "web_search",
    expected: /\bSeahawks\b/i,
  },
  {
    name: "fetch",
    message: "Read https://example.com/ and tell me its exact heading.",
    tool: "web_fetch",
    expected: /\bExample Domain\b/i,
  },
  {
    name: "correction",
    message: "Actually, switch to Tokyo and eleven instead. Repeat just the final city, day and time.",
    tool: null,
    expected: /\bTokyo\b/i,
  },
];

export default cases.map(({ name, message, tool, expected }) =>
  defineEval({
    description: name,
    async test(t) {
      const prior =
        name === "correction"
          ? await t.session({
              history: [
                { role: "user", text: "Let's meet in New York on Friday at ten." },
                { role: "assistant", text: "New York, Friday at ten." },
              ],
            })
          : undefined;
      const start = performance.now();
      const turn = await (prior ?? t).send(message);
      const ms = Math.round(performance.now() - start);
      const calls = new Map<string, string>();
      const sources = new Set<string>();
      for (const event of turn.events) {
        if (event.type === "call.requested") calls.set(event.data.callId, event.data.capability.name);
        if (
          event.type === "call.settled" &&
          event.data.outcome === "completed" &&
          tool &&
          calls.get(event.data.callId) === tool
        ) {
          for (const url of presentTool(tool)!.sources(event.data.output)) sources.add(url);
        }
      }
      const reply = turn.reply ?? "";
      const text = reply.replace(/https:\/\/\S+/g, "").trim();
      const cited = [...reply.matchAll(/https:\/\/[^\s)\]>]+/g)].some(([url]) =>
        sources.has(publicUrl(url) ?? ""),
      );
      const correct =
        expected.test(text) &&
        (tool === "web_search"
          ? // Naming both teams alone doesn't tell the caller who won.
            /\b(Knicks|Seahawks)\b.{0,34}\b(won|beat|defeated|winning)\b/is.test(text)
          : tool === "web_fetch" ||
            (/\bFriday\b/i.test(text) &&
              /\b(11|eleven)\b/i.test(text) &&
              !/New York|\b(10|ten)\b/i.test(text)));
      const ok = turn.status === "completed" && correct && (tool ? cited : calls.size === 0);
      const tokens = usage(turn.view).total;
      t.log(
        JSON.stringify({
          name,
          ms,
          ok,
          correct,
          cited,
          calls: [...calls.values()],
          reply: reply.slice(0, 500),
          cost: tokens.costUsd,
        }),
      );
      t.succeeded();
      t.check(ok, equals(true));
    },
  }),
);
