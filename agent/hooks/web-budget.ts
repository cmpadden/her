import { defineState } from "eve/context";
import { defineHook } from "eve/hooks";

// Keep the public demo's lookup budget independent of the number of messages.
const lookups = defineState("demo.lookups", () => 0);

export default defineHook({
  events: {
    "call.requested"(event, ctx) {
      const { name } = event.data.capability;
      if (name !== "web_search" && name !== "web_fetch") return;
      if (lookups.get() >= 12) return ctx.cancel("Web lookup limit reached for this conversation.");
      lookups.update((n) => n + 1);
    },
  },
});
