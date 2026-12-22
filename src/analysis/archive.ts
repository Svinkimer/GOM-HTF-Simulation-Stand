import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { BatchConfig } from "../experiments/batch.js";
import type { PlanningRequest, measureSearch } from "../experiments/search.js";
import { median, type Attempt, type Episode, type SearchPair } from "./tables.js";

type SearchEpisode = { status: string; requests?: number; repeats?: number };
type Call = ReturnType<typeof measureSearch>["calls"][number];
type Key = (string | number)[];

// Consume each expected row once. Leftovers indicate an undeclared matrix entry.
function index<T>(dir: string, file: string, fields: string[]) {
  const path = join(dir, file + ".jsonl");
  const rows = new Map<string, T>();
  const lines = existsSync(path) ? readFileSync(path, "utf8").split(/\r?\n/) : [];
  for (const line of lines) {
    if (!line.trim()) continue;
    const row = JSON.parse(line);
    const id = JSON.stringify(fields.map((f) => row[f]));
    if (rows.has(id)) throw new Error(`Дубликат в ${file} ${id}`);
    rows.set(id, row);
  }
  return {
    take(key: Key) {
      const id = JSON.stringify(key);
      const row = rows.get(id);
      if (!row) throw new Error(`Пропуск в ${file} ${id}`);
      rows.delete(id);
      return row;
    },
    finish() {
      if (rows.size) throw new Error(`Лишняя запись в ${file} ${rows.keys().next().value}`);
    },
  };
}

function check(ok: unknown, key: Key): asserts ok {
  if (!ok) throw new Error(`Несогласованные данные ${JSON.stringify(key)}`);
}

function collect(input: PlanningRequest, key: Key, mode: Attempt["mode"], searchRepeats: number,
                 attempts: ReturnType<typeof index<Attempt & { repeat: number }>>, calls: ReturnType<typeof index<Call>>) {
  const id = input.attemptId;
  const times: number[] = [];
  let first: (Attempt & { repeat: number }) | undefined;
  for (let repeat = 0; repeat < searchRepeats; repeat++) {
    const k = [...key, id, mode, repeat];
    const row = attempts.take(k);
    if (row.status === "error") continue;
    check(typeof row.status === "string" && Array.isArray(row.actions) && row.length === row.actions.length &&
      Number.isFinite(row.cost) && row.cost >= 0, k);
    check(row.agentId === input.intentions.agentId && row.tick === input.world.tick &&
      isDeepStrictEqual(row.limits, input.limits) && Number.isFinite(row.buildMs) && row.buildMs >= 0 &&
      Number.isSafeInteger(row.calls) && row.calls >= 0, k);
    const totals = { expansions: 0, actionChecks: 0, cycles: 0, duplicates: 0 };
    for (let i = 0; i < row.calls; i++) {
      const call = calls.take([...k, i]);
      for (const field of Object.keys(totals) as (keyof typeof totals)[]) {
        check(Number.isSafeInteger(call[field]) && call[field] >= 0, k);
        totals[field] += call[field];
      }
    }
    check(Object.entries(totals).every(([f, v]) => row[f as keyof typeof totals] === v), k);
    if (first) check(isDeepStrictEqual(first, { ...row, repeat: first.repeat, buildMs: first.buildMs }), k);
    first ??= row;
    times.push(row.buildMs);
  }
  return first && times.length === searchRepeats ? { ...first, buildMs: median(times) } : null;
}

export function readArchive(run: string) {
  const { config, series }: { config: BatchConfig; series: string } =
    JSON.parse(readFileSync(join(run, "manifest.json"), "utf8"));
  const { phase, seeds, scenarios, architectures, searchRepeats } = config;
  check(["smoke", "pilot", "main"].includes(phase) && ["both", "architectures", "search"].includes(series) &&
    seeds.length && scenarios.length && architectures.length && Number.isSafeInteger(searchRepeats) && searchRepeats > 0, ["manifest"]);
  const dir = join(run, phase);
  const world = ["phase", "scenario", "seed"];
  const request = [...world, "attemptId"];
  const attempt = [...request, "mode", "repeat"];
  const worlds = index<{ initial: unknown }>(dir, "worlds", world);
  const arch = index<Episode & { mode: string | null }>(dir, "architectures/episodes", [...world, "ai"]);
  const modes = index<SearchEpisode>(dir, "search/episodes", [...world, "mode"]);
  const sources = index<{ mode: string }>(dir, "search/sources", world);
  const requests = index<{ request: PlanningRequest }>(dir, "search/requests", request);
  const attempts = index<Attempt & { repeat: number }>(dir, "search/attempts", attempt);
  const calls = index<Call>(dir, "search/calls", [...attempt, "callIndex"]);
  const episodes: Episode[] = [];
  const pairs: SearchPair[] = [];
  const failedEpisodes: string[] = [], failedPairs: string[] = [];
  for (const scenario of scenarios) for (const seed of seeds) {
    const key = [phase, scenario, seed];
    let hasWorld = false;
    if (series !== "search") for (const ai of architectures) {
      const row = arch.take([...key, ai]);
      check(row.mode === (ai === "gom-htf" ? config.gomMode : null), [...key, ai]);
      check(row.status === "error" || (row.status === "ok" && "quest" in row && "candidate" in row), [...key, ai]);
      if (row.status === "ok") hasWorld = true;
      episodes.push(row);
    }
    if (series !== "architectures") {
      const left = modes.take([...key, "bfs"]), right = modes.take([...key, "bfs-visited"]);
      if (left.status === "error" || right.status === "error") failedEpisodes.push(scenario);
      const count = left.requests;
      check(count === right.requests, key);
      if (count === undefined) {
        check(left.status === "error" && right.status === "error", key);
      } else {
        hasWorld = true;
        check(Number.isSafeInteger(count) && count >= 0 && sources.take(key).mode === config.gomMode &&
          [left, right].every((r) => ["ok", "error"].includes(r.status) && r.repeats === searchRepeats), key);
        for (let id = 1; id <= count; id++) {
          const input = requests.take([...key, id]).request;
          check(input.attemptId === id && input.scenario.seed === seed && input.scenario.id === scenario &&
            isDeepStrictEqual(input.limits, config.limits), [...key, id]);
          const bfs = collect(input, key, "bfs", searchRepeats, attempts, calls);
          const visited = collect(input, key, "bfs-visited", searchRepeats, attempts, calls);
          if (bfs && visited) pairs.push({ scenario, bfs, "bfs-visited": visited });
          else failedPairs.push(scenario);
        }
      }
    }
    if (hasWorld) check(worlds.take(key).initial, key);
  }
  for (const table of [worlds, arch, modes, sources, requests, attempts, calls]) table.finish();
  return { config, series, episodes, pairs, failedEpisodes, failedPairs };
}
