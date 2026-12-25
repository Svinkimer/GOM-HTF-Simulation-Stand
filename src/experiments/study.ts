import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pluginRegistry } from "../plugins.js";
import { createScenario } from "../scenario.js";
import type { SettlementConfig } from "../scenarios/settlement.js";
import { runBatch, validate, type BatchConfig } from "./batch.js";
import { searchModes } from "./search.js";

export interface StudyConfig extends BatchConfig {
  conditions: Record<string, Partial<SettlementConfig>>;
}

export function studyBatches(config: StudyConfig, series: string) {
  validate(config);
  if (!["both", "architectures", "search"].includes(series)) throw new Error("Unknown series");
  const { conditions, ...base } = config;
  if (base.architectures.some((ai) => !Object.hasOwn(pluginRegistry, ai))) throw new Error("Unknown architecture");
  base.searchModes ??= [...searchModes];
  base.limits = { ...base.limits, maxAttemptWork: base.limits.maxAttemptWork ?? base.limits.maxExpansions };
  if (base.scenarios.length !== 1 || base.scenarios[0] !== "settlement" || base.gomMode !== "bfs" ||
      !conditions || !Object.keys(conditions).length || Array.isArray(conditions)) {
    throw new Error("Expected settlement conditions with bfs");
  }
  return Object.entries(conditions).map(([id, overrides]) => {
    if (!/^[A-Z]$/.test(id) || !overrides || typeof overrides !== "object" || Array.isArray(overrides)) {
      throw new Error("Invalid condition");
    }
    const settlement = { ...base.settlement, ...overrides };
    const { config: world } = createScenario({ seed: base.seeds[0]!, iterations: base.iterations,
      agentCount: 16, locationCount: 12, settlement }, "settlement");
    if (Object.keys(settlement).some((key) => !(key in world.settlement!))) throw new Error("Unknown settlement setting");
    return { id, config: { ...base, settlement } };
  });
}

export function studyMatrix(config: StudyConfig, series = "both") {
  const batches = studyBatches(config, series);
  const a = series === "search" ? 0 : config.architectures.length;
  const b = series === "architectures" ? 0 : (config.searchModes ?? searchModes).length;
  const counts = (worlds: number) => ({
    worlds, episodes: a * worlds, maxChecks: 3 * a * worlds, maxReplays: 6 * a * worlds,
    maxSimulations: 7 * a * worlds, bfsSources: b ? worlds : 0, searchRows: b * worlds,
    rows: (a + b) * worlds,
  });
  const n = config.seeds.length, w = config.warmupSeeds.length;
  return { phase: config.phase, series, ticks: config.iterations, architectures: a ? config.architectures : [],
    searchModes: b ? config.searchModes ?? searchModes : [], searchRepeats: b ? config.searchRepeats : 0,
    conditions: batches.map(({ id }) => ({ id, ...counts(n) })), total: counts(n * batches.length),
    warmup: { ...counts(w * batches.length), searchRepeats: b ? 1 : 0 } };
}

export function runStudy(config: StudyConfig, id: string, root = "runs", series = "both") {
  const batches = studyBatches(config, series);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id)) throw new Error("Invalid run ID");
  mkdirSync(root, { recursive: true });
  const dir = join(root, id);
  mkdirSync(dir);
  writeFileSync(join(dir, "study.json"), JSON.stringify({ id, series, config }, null, 2));
  let rows = 0, errors = 0;
  for (const batch of batches) {
    const result = runBatch(batch.config, batch.id, dir, series);
    rows += result.rows;
    errors += result.errors;
  }
  const summary = { id, rows, errors, finishedAt: new Date().toISOString() };
  writeFileSync(join(dir, "summary.json"), JSON.stringify(summary, null, 2));
  return { dir, ...summary };
}
