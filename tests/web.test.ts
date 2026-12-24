import assert from "node:assert/strict";
import { test } from "node:test";
import { presentTool, publicUrl } from "../agent/lib/web.ts";

test("only public HTTPS links are accepted", () => {
  for (const url of [
    "data:text/plain,test",
    "https://user:password@example.com",
    "https://example.com/?token=x",
  ]) {
    assert.equal(publicUrl(url), undefined);
  }
  assert.equal(publicUrl("https://example.com/#heading"), "https://example.com/");
});

test("only explicitly presented tools can publish source URLs", () => {
  const url = "https://example.com/";
  assert.deepEqual(
    presentTool("web_search")?.sources({ results: [{ url }, { url: "javascript:alert()" }] }),
    [url],
  );
  assert.deepEqual(presentTool("web_fetch")?.sources({ url, content: "Example" }), [url]);
  assert.deepEqual(presentTool("web_fetch")?.sources({ url, content: "" }), []);
  assert.equal(presentTool("lookup_private_account"), undefined);
});
