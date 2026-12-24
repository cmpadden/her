// Opt-in, billable. Run the actual agent and tools without changing the live model.
import { execFile } from "node:child_process";
import { copyFile, cp, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const reasoning = "low";
const candidates = [
  "amazon/ergo-1.0",
  "zai/glm-5.3-flash",
  "deepseek/deepseek-v4.1-flash-1017-fast",
  "deepseek/deepseek-v4.1-flash",
  "deepseek/deepseek-v4.1-flash-1214",
  "openai/gpt-6-luna",
  "openai/gpt-6-luna-fast",
  "anthropic/claude-haiku-5.5",
  "google/gemini-3.6-flash",
  "nvidia/nemotron-3.5-lightning",
  "meta/muse-ember-1.1",
] as const;

const option = (key: string) => process.argv.find((arg) => arg.startsWith(`--${key}=`))?.split("=")[1];
const filter = option("model");
const models = candidates.filter((id) => !filter || filter.split(",").some((part) => id.includes(part)));
const repeat = Number(option("repeat") ?? 3);
if (!models.length) throw new Error(`No model matches ${filter}`);
if (!Number.isInteger(repeat) || repeat < 1 || repeat > 10) throw new Error("Use --repeat=1 through 10.");
if (!process.env.AI_GATEWAY_API_KEY && !process.env.VERCEL_OIDC_TOKEN)
  throw new Error("Set Gateway credentials first.");

const output = resolve(".eve", "benchmarks", new Date().toISOString().replaceAll(":", "-"));
await mkdir(output, { recursive: true });
console.log(`Running ${models.length} models × ${repeat} rounds. Results: ${output}`);

type Sample = {
  name: string;
  ms: number;
  ok: boolean;
  correct: boolean;
  cited: boolean;
  calls: string[];
  reply: string;
  cost?: number;
};
type Result = {
  id: string;
  verdict: string;
  result?: { logs?: string[]; events?: { type: string; data: { modelId?: string } }[] };
};

async function measure(model: string) {
  const cwd = await mkdtemp(join(output, "work-"));
  try {
    await cp("agent", join(cwd, "agent"), { recursive: true });
    await copyFile("package.json", join(cwd, "package.json"));
    await rename(join(cwd, "agent/agent.ts"), join(cwd, "agent/base.ts"));
    await writeFile(
      join(cwd, "agent/agent.ts"),
      `import { defineAgent } from "eve";
import base from "./base.ts";
export default defineAgent({ ...base, model: "${model}", reasoning: "${reasoning}" });\n`,
    );
    await mkdir(join(cwd, "evals"));
    await copyFile("scripts/turns.eval.ts", join(cwd, "evals/turns.eval.ts"));
    await writeFile(
      join(cwd, "evals/evals.config.ts"),
      'import { defineEvalConfig } from "eve/evals";\nexport default defineEvalConfig({});\n',
    );
    // A failed assertion gives eve eval a nonzero exit code, but still has a report.
    const { stdout } = await run(
      resolve("node_modules/.bin/eve"),
      [
        "eval",
        "--json",
        "--skip-report",
        "--max-concurrency",
        "1",
        "--repeat",
        String(repeat),
        "--timeout",
        "25000",
      ],
      { cwd, maxBuffer: 96 * 1024 * 1024 },
    ).catch((e) => {
      if (!e.stdout?.trim().startsWith("{")) throw new Error(`eve eval failed (exit ${e.code})`);
      return { stdout: e.stdout as string };
    });
    const { results }: { results: Result[] } = JSON.parse(stdout);
    const samples: Sample[] = [];
    const errors: string[] = [];
    for (const row of results) {
      const ids = row.result?.events?.filter((e) => e.type === "model.started").map((e) => e.data.modelId);
      const log = row.result?.logs?.[0];
      if (!log || !ids?.length || ids.some((id) => id !== model)) {
        errors.push(`${row.id}: ${row.verdict} (${ids?.join() || "no model"})`);
        continue;
      }
      const sample: Sample = JSON.parse(log);
      sample.ok &&= row.verdict === "passed";
      samples.push(sample);
      if (process.argv.includes("--verbose"))
        console.log(model, sample.name, sample.ms, sample.ok, sample.reply);
    }
    await writeFile(
      join(output, `${model.replace("/", "-")}.json`),
      JSON.stringify({ model, reasoning, samples, errors }, null, 2),
    );
    if (errors.length) {
      console.error(model, errors);
      process.exitCode = 1;
    }
    return { samples, count: results.length };
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

function median(rows: Sample[]) {
  const a = rows.map((r) => r.ms).sort((a, b) => a - b);
  return a.length ? Math.round((a[Math.floor((a.length - 1) / 2)] + a[Math.floor(a.length / 2)]) / 2) : null;
}

const queue = [...models];
async function worker() {
  const rows = [];
  while (queue.length) {
    const model = queue.shift()!;
    try {
      const { samples, count } = await measure(model);
      const search = samples.filter((s) => ["nba", "misheard", "nfl"].includes(s.name));
      const row = {
        model,
        reasoning,
        answers: `${samples.filter((s) => s.correct).length}/${count}`,
        passed: `${samples.filter((s) => s.ok).length}/${count}`,
        searchMs: median(search),
        misheardMs: median(search.filter((s) => s.name === "misheard")),
        fetchMs: median(samples.filter((s) => s.name === "fetch")),
        correctionMs: median(samples.filter((s) => s.name === "correction")),
        slowestMs: samples.length ? Math.max(...samples.map((s) => s.ms)) : null,
      };
      rows.push(row);
      console.log(`${model}: ${row.passed} passed, search median ${row.searchMs ?? "n/a"} ms`);
    } catch (error) {
      console.error(model, error instanceof Error ? error.message : "Failed");
      process.exitCode = 1;
    }
  }
  return rows;
}
const results = await Promise.all(Array.from({ length: Math.min(3, models.length) }, worker));
console.table(results.flat().sort((a, b) => (a.searchMs ?? Infinity) - (b.searchMs ?? Infinity)));
