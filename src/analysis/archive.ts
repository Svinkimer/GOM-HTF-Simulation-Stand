import { closeSync, existsSync, openSync, readFileSync, readSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { BatchConfig } from "../experiments/batch.js";
import { searchModes as availableModes, type InactiveRequest, type PlanningRequest, type measureSearch } from "../experiments/search.js";
import type { SearchMode } from "../search/bfs.js";
import type { InitialConditions, SimulationResult } from "../types.js";
import { methodSequence } from "./comparisons.js";
import { settlementOutcomes } from "./decisions.js";
import { median, type Attempt, type Episode, type SearchPair } from "./tables.js";

type SearchEpisode = { status: string; requests?: number; repeats?: number };
type Call = ReturnType<typeof measureSearch>["calls"][number];
type Key = (string | number)[];

interface RequestRow {
  phase: string;
  scenario: string;
  seed: string;
  attemptId: number;
  request?: PlanningRequest;
  inactive?: InactiveRequest;
}

// Keep only one world's index and at most one full request in memory.
function* lines<T>(path: string) {
  if (!existsSync(path)) return;
  const fd = openSync(path, "r");
  const buffer = Buffer.alloc(64 * 1024);
  let rest = Buffer.alloc(0);
  try {
    let size: number;
    while ((size = readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      const bytes = Buffer.concat([rest, buffer.subarray(0, size)]);
      let start = 0;
      for (let end = bytes.indexOf(10); end !== -1; end = bytes.indexOf(10, start)) {
        yield JSON.parse(bytes.toString("utf8", start, end)) as T;
        start = end + 1;
      }
      rest = bytes.subarray(start);
    }
    if (rest.length) throw new Error(`Обрыв в ${path}`);
  } finally {
    closeSync(fd);
  }
}

// Consume each expected row once. Leftovers indicate an undeclared matrix entry.
function index<T>(dir: string, file: string, fields: string[]) {
  const source = lines<T & Record<string, unknown>>(join(dir, file + ".jsonl"));
  const rows = new Map<string, T>();
  let next: (T & Record<string, unknown>) | undefined;
  return {
    load(key: Key) {
      if (rows.size) throw new Error(`Лишняя запись в ${file} ${rows.keys().next().value}`);
      next ??= source.next().value ?? undefined;
      while (next && key.every((part, i) => part === next![fields[i]!])) {
        const row = next;
        const id = JSON.stringify(fields.map((f) => row[f]));
        if (rows.has(id)) throw new Error(`Дубликат в ${file} ${id}`);
        rows.set(id, row);
        next = source.next().value ?? undefined;
      }
    },
    take(key: Key) {
      const id = JSON.stringify(key);
      const row = rows.get(id);
      if (!row) throw new Error(`Пропуск в ${file} ${id}`);
      rows.delete(id);
      return row;
    },
    finish() {
      if (rows.size || next) throw new Error(`Лишняя запись в ${file}`);
    },
    close() { source.return(undefined); },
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
    if (input.targetTaskId !== undefined) {
      check(row.targetTaskId === input.targetTaskId && Number.isSafeInteger(row.directChecks) && row.directChecks >= 0 &&
        row.expansions + row.directChecks <= (input.limits.maxAttemptWork ?? Infinity), k);
      if (row.status === "found") check(row.verification?.valid && row.verification.cost === row.cost &&
        row.taskId === input.targetTaskId && row.length > 0 && !row.changedGoal && row.withinDeadline !== false, k);
    }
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
  const { id, config, series, schemaVersion }: { id: string; config: BatchConfig; series: string; schemaVersion?: number } =
    JSON.parse(readFileSync(join(run, "manifest.json"), "utf8"));
  const searchModes: SearchMode[] = schemaVersion === 2 ? config.searchModes! : ["bfs", "bfs-visited"];
  check((schemaVersion === undefined || schemaVersion === 2) && Array.isArray(searchModes) && searchModes.length &&
    new Set(searchModes).size === searchModes.length && searchModes.every((mode) => availableModes.includes(mode)), ["manifest"]);
  const summary = JSON.parse(readFileSync(join(run, "summary.json"), "utf8"));
  const { phase, seeds, scenarios, architectures, searchRepeats } = config;
  check(["smoke", "pilot", "main"].includes(phase) && ["both", "architectures", "search"].includes(series) &&
    seeds.length && scenarios.length && architectures.length && Number.isSafeInteger(searchRepeats) && searchRepeats > 0, ["manifest"]);
  const dir = join(run, phase);
  const world = ["phase", "scenario", "seed"];
  const attempt = [...world, "attemptId", "mode", "repeat"];
  const worlds = index<{ initial: InitialConditions }>(dir, "worlds", world);
  const settlementWorlds = new Map<string, InitialConditions>();
  const arch = index<Episode & { mode: string | null; main?: SimulationResult }>(dir, "architectures/episodes", [...world, "ai"]);
  const modes = index<SearchEpisode>(dir, "search/episodes", [...world, "mode"]);
  const sources = index<{ mode: string; requests?: number; active?: number }>(dir, "search/sources", world);
  const requests = lines<RequestRow>(join(dir, "search/requests.jsonl"));
  const attempts = index<Attempt & { repeat: number }>(dir, "search/attempts", attempt);
  const calls = index<Call>(dir, "search/calls", [...attempt, "callIndex"]);
  const episodes: Episode[] = [];
  const pairs: SearchPair[] = [];
  const failedEpisodes: string[] = [], failedPairs: string[] = [];
  const perWorld = (series === "search" ? 0 : architectures.length) + (series === "architectures" ? 0 : searchModes.length);
  check(summary.id === id && summary.finishedAt && summary.rows === perWorld * scenarios.length * (seeds.length + config.warmupSeeds.length),
    ["summary"]);
  const tables = [worlds, arch, modes, sources, attempts, calls];
  try {
    for (const scenario of scenarios) for (const seed of seeds) {
      const key = [phase, scenario, seed];
      for (const table of tables) table.load(key);
      let hasWorld = false;
      if (series !== "search") for (const ai of architectures) {
        const row = arch.take([...key, ai]);
        check(row.mode === (ai === "gom-htf" ? config.gomMode : null), [...key, ai]);
        check(row.status === "error" || (row.status === "ok" && "quest" in row && "candidate" in row), [...key, ai]);
        if (row.status === "ok" && schemaVersion === 2) {
          check(row.main?.config.iterations === config.iterations, [...key, ai]);
          if (scenario === "settlement") {
            const report = row.settlement;
            check(report && report.totalObstacles >= report.checks.length && report.checks.length <= 3 &&
              isDeepStrictEqual(report.quests, report.checks.flatMap((c) => c.quest ? [c.quest] : [])), [...key, ai]);
            check(row.main.world?.settlement && Array.isArray(row.main.obstacles) &&
              row.main.obstacles.length === report.totalObstacles &&
              row.main.obstacles.every((o) => row.main!.world.tasks[o.taskId]), [...key, ai]);
          }
        }
        if (row.status === "ok") hasWorld = true;
        episodes.push({ scenario, seed, ai, status: row.status, quest: row.quest, candidate: row.candidate,
          methods: row.settlement && row.main?.actionResults ? methodSequence(row.main) : undefined,
          outcomes: row.status === "ok" && row.settlement && row.main?.obstacles ? settlementOutcomes(row.main) : undefined,
          settlement: row.settlement, main: row.main && { config: row.main.config } });
      }
      if (series !== "architectures") {
        const entries = searchModes.map((mode) => modes.take([...key, mode]));
        if (entries.some((r) => r.status === "error")) failedEpisodes.push(scenario);
        const count = entries[0]!.requests;
        check(entries.every((r) => r.requests === count), key);
        if (count === undefined) {
          check(entries.every((r) => r.status === "error"), key);
        } else {
          hasWorld = true;
          const source = sources.take(key);
          check(Number.isSafeInteger(count) && count >= 0 && source.mode === (schemaVersion === 2 ? "bfs" : config.gomMode) &&
            entries.every((r) => ["ok", "error"].includes(r.status) && r.repeats === searchRepeats), key);
          let active = 0;
          const failed = new Set<SearchMode>();
          for (let id = 1; id <= count; id++) {
            const row = requests.next().value;
            check(row && isDeepStrictEqual([row.phase, row.scenario, row.seed, row.attemptId], [...key, id]), [...key, id]);
            const pair: SearchPair = { scenario, seed, attemptId: id, modes: {}, technical: [] };
            pairs.push(pair);
            if (row.inactive) {
              check(schemaVersion === 2 && !row.request && row.inactive.attemptId === id &&
                ["no_active_goal", "already_satisfied", "blocked_before_search"].includes(row.inactive.status) &&
                typeof row.inactive.agentId === "string" && Number.isSafeInteger(row.inactive.tick) &&
                row.inactive.tick >= 0 && row.inactive.tick < config.iterations, [...key, id]);
              pair.inactive = row.inactive.status;
              continue;
            }
            active++;
            const input = row.request;
            check(input && (schemaVersion !== 2 || typeof input.targetTaskId === "string"), [...key, id]);
            check(input.attemptId === id && input.scenario.seed === seed && input.scenario.id === scenario &&
              isDeepStrictEqual(input.limits, config.limits), [...key, id]);
            for (const mode of searchModes) {
              const result = collect(input, key, mode, searchRepeats, attempts, calls);
              if (result) pair.modes[mode] = result;
              else {
                pair.technical.push(mode);
                failed.add(mode);
              }
            }
            if (pair.technical.length) failedPairs.push(scenario);
          }
          if (schemaVersion === 2) check(source.requests === count && source.active === active &&
            entries.every((r, i) => failed.has(searchModes[i]!) === (r.status === "error")), key);
        }
      }
      if (hasWorld) {
        const { initial } = worlds.take(key);
        check(initial, key);
        if (scenario === "settlement") settlementWorlds.set(seed, initial);
      }
    }
    check(requests.next().done, ["search/requests", "extra"]);
    for (const table of tables) table.finish();
  } finally {
    requests.return(undefined);
    for (const table of tables) table.close();
  }
  return { config, series, episodes, pairs, failedEpisodes, failedPairs, searchModes, worlds: settlementWorlds };
}
