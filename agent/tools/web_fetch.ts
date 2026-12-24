import { defineTool } from "eve/tools";
import { webFetch } from "eve/tools/web_fetch";
import { publicUrl } from "../lib/web.ts";

export default defineTool({
  ...webFetch,
  execute(input, ctx) {
    const url = publicUrl(input.url);
    if (!url) throw new Error("Please use a public HTTPS link without credentials.");
    // Keep eve's destination and redirect checks on the actual request.
    return webFetch.execute({ ...input, url }, ctx);
  },
});
