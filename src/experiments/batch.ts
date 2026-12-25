import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { arch, cpus, platform, release } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { runReplay } from "../quests/replay.js";
import type { SearchLimits, SearchMode } from "../search/bfs.js";
import { runSimulation } from "../simulation.js";
import type { AiPluginId, InitialConditions } from "../types.js";
import { measureSearch, searchModes, searchOrder, type InactiveRequest, type PlanningRequest } from "./search.js";

export interface BatchConfig {
  settlement?: Partial<import("../scenarios/settlement.js").SettlementConfig>;
  phase: "pilot" | "main" | "smoke";
  scenarios: string[];
  architectures: AiPluginId[];
  warmupSeeds: string[];
  seeds: string[];
  iterations: number;
  gomMode: SearchMode;
  limits: SearchLimits;
  searchRepeats: number;
  searchModes?: SearchMode[];
}

export function validate(config: BatchConfig) {
  if (!["pilot", "main", "smoke"].includes(config.phase) ||
      !["bfs", "bfs-visited", "direct", "direct-neighbor"].includes(config.gomMode)) {
    throw new Error("Invalid phase or GOM-HTF mode");
  }
  for (const key of ["scenarios", "architectures", "seeds", "warmupSeeds"] as const) {
    const values = config[key];
    if (!Array.isArray(values) || (!values.length && key !== "warmupSeeds") ||
        values.some((v) => typeof v !== "string" || !v.trim()) || new Set(values).size !== values.length) {
      throw new Error(`Invalid or duplicate entries in ${key}`);
    }
  }
  if (config.seeds.some((s) => config.warmupSeeds.includes(s))) throw new Error("Warmup and measurement seeds overlap");
  const modes = config.searchModes ?? searchModes;
  if (!Array.isArray(modes) || !modes.length || new Set(modes).size !== modes.length || modes.some((m) => !searchModes.includes(m))) {
    throw new Error("Invalid or duplicate search modes");
  }
  const { iterations, searchRepeats, limits } = config;
  if (![iterations, searchRepeats].every((n) => Number.isSafeInteger(n) && n > 0) ||
      ![limits?.maxDepth, limits?.maxExpansions, limits?.maxAttemptWork ?? 0].every((n) => Number.isSafeInteger(n) && n >= 0)) {
    throw new Error("Invalid horizon, repeats or search limits");
  }
}

function environment() {
  const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" }).trim();
  const packages = JSON.parse(readFileSync("package-lock.json", "utf8")).packages;
  const dependencies = Object.fromEntries(Object.keys(packages).filter(Boolean).map((path) =>
    [path.replace(/^node_modules\//, ""), JSON.parse(readFileSync(join(path, "package.json"), "utf8")).version]));
  const processors = cpus();
  return {
    sha: git("rev-parse", "HEAD"), dirty: Boolean(git("status", "--porcelain")),
    node: process.version, dependencies, os: platform(), release: release(), arch: arch(),
    cpu: processors[0]?.model, logicalCpus: processors.length,
  };
}

function log(file: string, row: object) {
  appendFileSync(file, JSON.stringify(row) + "\n");
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export function runBatch(config: BatchConfig, id: string, root = "runs", series = "both") {
  validate(config);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id)) throw new Error("Invalid run ID");
  if (!["both", "architectures", "search"].includes(series)) throw new Error("Unknown series");
  const modes = config.searchModes ?? [...searchModes];
  const limits = { ...config.limits, maxAttemptWork: config.limits.maxAttemptWork ?? config.limits.maxExpansions };
  const manifest = { id, series, schemaVersion: 2, startedAt: new Date().toISOString(),
    config: { ...config, searchModes: modes, limits }, environment: environment() };
  mkdirSync(root, { recursive: true });
  const dir = join(root, id);
  mkdirSync(dir); // Atomic reservation: even a partially written run must never be reused.
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2));
  let errors = 0;
  let rows = 0;
  const phases = [["warmup", config.warmupSeeds], [config.phase, config.seeds]] as const;
  for (const [phase, seeds] of phases) {
    if (!seeds.length) continue;
    const path = join(dir, phase);
    const architectures = join(path, "architectures");
    const search = join(path, "search");
    if (series !== "search") mkdirSync(architectures, { recursive: true });
    if (series !== "architectures") mkdirSync(search, { recursive: true });
    for (const scenario of config.scenarios) for (const seed of seeds) {
      const key = { phase, scenario, seed };
      const options = { scenario, seed, iterations: config.iterations, agents: 4, locations: 6,
        searchMode: config.gomMode, searchLimits: limits, settlement: config.settlement };
      let initial: InitialConditions | undefined;
      function checkWorld(actual: InitialConditions | undefined) {
        if (!actual) throw new Error("Scenario does not provide initial conditions");
        if (initial && !isDeepStrictEqual(actual, initial)) throw new Error("Initial world or schedule mismatch");
        if (!initial) {
          initial = actual;
          log(join(path, "worlds.jsonl"), { ...key, initial });
        }
      }
      function record(folder: string, row: object, failed = false) {
        log(join(folder, "episodes.jsonl"), { ...key, status: failed ? "error" : "ok", ...row });
        rows++;
        if (failed) errors++;
      }

      if (series !== "search") for (const ai of config.architectures) {
        const mode = ai === "gom-htf" ? config.gomMode : null;
        try {
          const { main, comparison, candidate, quest, settlement } = runReplay({ ...options, ai });
          checkWorld(main.initialConditions);
          const { initialConditions, ...episode } = main;
          record(architectures, { ai, mode, quest, candidate, comparison, settlement, main: episode });
        } catch (error) {
          record(architectures, { ai, mode, error: message(error) }, true);
        }
      }

      if (series === "architectures") continue;
      const ai = "gom-htf";
      const requests: (PlanningRequest | InactiveRequest)[] = [];
      try {
        const source = runSimulation({ ...options, ai, searchMode: "bfs" }, {
          onPlanningRequest: (r) => requests.push(r), onInactiveRequest: (r) => requests.push(r),
        });
        checkWorld(source.initialConditions);
        log(join(search, "sources.jsonl"), { ...key, ai, mode: "bfs", requests: requests.length,
          active: requests.filter((r) => "world" in r).length, events: source.world.events });
      } catch (error) {
        for (const mode of modes) record(search, { ai, mode, error: message(error) }, true);
        continue;
      }
      const failed = new Set<SearchMode>();
      const repeats = phase === "warmup" ? 1 : config.searchRepeats;
      for (const request of requests) {
        if (!("world" in request)) {
          log(join(search, "requests.jsonl"), { ...key, attemptId: request.attemptId, inactive: request });
          continue;
        }
        log(join(search, "requests.jsonl"), { ...key, attemptId: request.attemptId, request });
        for (let repeat = 0; repeat < repeats; repeat++) {
          for (const mode of searchOrder(request.attemptId, repeat, modes)) {
            const attemptKey = { ...key, repeat, mode, attemptId: request.attemptId };
            let result;
            try {
              result = measureSearch(request, mode);
            } catch (error) {
              failed.add(mode);
              log(join(search, "attempts.jsonl"), { ...attemptKey, status: "error", error: message(error) });
              continue;
            }
            log(join(search, "attempts.jsonl"), { ...key, repeat, ...result.attempt });
            for (const call of result.calls) log(join(search, "calls.jsonl"), { ...key, repeat, ...call });
          }
        }
      }
      for (const mode of modes) record(search, { ai, mode, requests: requests.length, repeats }, failed.has(mode));
    }
  }
  const summary = { id, rows, errors, finishedAt: new Date().toISOString() };
  writeFileSync(join(dir, "summary.json"), JSON.stringify(summary, null, 2));
  return { dir, ...summary };
}
