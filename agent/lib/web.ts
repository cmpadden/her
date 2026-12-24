import { z } from "zod";

export function publicUrl(value: string) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port || url.href.length > 2048)
      return;
    for (const key of url.searchParams.keys()) {
      if (/token|key|secret|signature|password|credential|authorization/i.test(key)) return;
    }
    url.hash = "";
    return url.href;
  } catch {
    return;
  }
}

const hits = z.object({ results: z.array(z.object({ url: z.string() })) });
const page = z.object({ url: z.string(), content: z.string().min(1) });

// Optional display metadata for this demo. Unknown tools work without a renderer;
// never publish arbitrary tool inputs, outputs or model-generated URLs to the UI.
export function presentTool(name: string) {
  if (name === "web_search")
    return {
      label: "Searching…",
      sources(output: unknown) {
        const results = hits.safeParse(output).data?.results ?? [];
        return results.map(({ url }) => publicUrl(url)).filter((s) => s !== undefined);
      },
    };
  if (name === "web_fetch")
    return {
      label: "Reading page…",
      sources(output: unknown) {
        const url = publicUrl(page.safeParse(output).data?.url ?? "");
        return url ? [url] : [];
      },
    };
}
