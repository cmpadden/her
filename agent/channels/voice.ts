import { none } from "eve/channels/auth";
import { voiceChannel } from "../lib/voice.ts";
import { classifyOverlap, shouldForward } from "../lib/steering.ts";
import { presentTool } from "../lib/web.ts";

export default voiceChannel({
  // Public, read-only demo. Use an application verifier for a private agent.
  auth: none(),
  origin: () => process.env.VOICE_DEMO_ORIGIN,
  classifyOverlap,
  shouldForward,
  presentTool,
});
