import { readdirSync, readFileSync } from "node:fs";
import type { Experimental_RealtimeServerEvent } from "ai";
import type { Mode } from "../agent/lib/protocol.ts";

export type FixtureMeta = {
  mode: Mode;
  scenario: string;
  events: number;
  audioTemplate?: Record<string, unknown>;
};

export type FixtureEntry = {
  t: number;
  event: Experimental_RealtimeServerEvent;
  pcm?: { bytes: number; rms: number };
};

export type Fixture = {
  name: string;
  meta: FixtureMeta;
  entries: FixtureEntry[];
};

type PcmDescriptor = { $pcm: { bytes: number; rms: number } };
type CompactAudioRow = [t: number, bytes: number, rms: number, responseId?: string, itemId?: string];

function isPcmDescriptor(val: unknown): val is PcmDescriptor {
  if (!val || typeof val !== "object" || !("$pcm" in val)) return false;
  const desc = (val as { $pcm?: unknown }).$pcm;
  return (
    !!desc &&
    typeof desc === "object" &&
    typeof (desc as { bytes?: unknown }).bytes === "number" &&
    typeof (desc as { rms?: unknown }).rms === "number"
  );
}

// Alternating +/-amp PCM16LE has exact RMS === amp for any sample count >= 1.
export function synthesizePcm(bytes: number, rms: number): Buffer {
  const usable = bytes & ~1;
  const buf = Buffer.alloc(usable);
  if (usable === 0 || rms <= 0) return buf;
  const amp = Math.min(32_767, Math.round(rms));
  const samples = usable >> 1;
  for (let i = 0; i < samples; i++) {
    buf.writeInt16LE(i % 2 === 0 ? amp : -amp, i * 2);
  }
  return buf;
}

function expandTemplate(
  val: unknown,
  subs: { delta: string; responseId?: string; itemId?: string },
): unknown {
  if (val === "$delta") return subs.delta;
  if (val === "$responseId") return subs.responseId;
  if (val === "$itemId") return subs.itemId;
  if (Array.isArray(val)) return val.map((item) => expandTemplate(item, subs));
  if (val && typeof val === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = expandTemplate(v, subs);
    }
    return out;
  }
  return val;
}

export function loadFixture(name: string): Fixture {
  const url = new URL(`./fixtures/${name}`, import.meta.url);
  const lines = readFileSync(url, "utf8").trim().split("\n");
  const header = JSON.parse(lines[0]) as { meta: FixtureMeta };
  const template = header.meta.audioTemplate;
  const entries: FixtureEntry[] = [];

  for (let i = 1; i < lines.length; i++) {
    const parsed = JSON.parse(lines[i]) as CompactAudioRow | { t: number; event: Record<string, unknown> };
    if (Array.isArray(parsed)) {
      if (!template) throw new Error(`${name}: compact audio row without meta.audioTemplate`);
      const [t, bytes, rms, responseId, itemId] = parsed;
      const delta = synthesizePcm(bytes, rms).toString("base64");
      const event = expandTemplate(template, { delta, responseId, itemId });
      entries.push({
        t,
        event: event as Experimental_RealtimeServerEvent,
        pcm: { bytes, rms },
      });
      continue;
    }

    const ev = { ...parsed.event };
    let pcm: { bytes: number; rms: number } | undefined;
    if (isPcmDescriptor(ev.delta)) {
      pcm = ev.delta.$pcm;
      const delta = synthesizePcm(pcm.bytes, pcm.rms).toString("base64");
      ev.delta = delta;
      if ("raw" in ev) ev.raw = expandTemplate(ev.raw, { delta });
    }
    entries.push({
      t: parsed.t,
      event: ev as unknown as Experimental_RealtimeServerEvent,
      pcm,
    });
  }
  return { name, meta: header.meta, entries };
}

export function listFixtures(): string[] {
  const dir = new URL("./fixtures/", import.meta.url);
  return readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl"))
    .sort();
}
