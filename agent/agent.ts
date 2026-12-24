import { defineAgent } from "eve";

export default defineAgent({
  model: "deepseek/deepseek-v4.1-flash-1214",
  reasoning: "low",
  defaultTools: false,
});
