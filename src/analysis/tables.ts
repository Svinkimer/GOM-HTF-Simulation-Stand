import { computeQuestMetrics } from "../quests/metrics.js";
import type { Quest } from "../quests/generator.js";
import type { measureSearch } from "../experiments/search.js";

type Value = number | null;
export function change(value: Value, base: Value) {
  const difference = value === null || base === null ? null : value - base;
  const reason = base === null ? "missing_baseline" : value === null ? "missing_value" : base === 0 ? "zero_baseline" : null;
  return { difference, percent: difference !== null && base ? 100 * difference / base : null, reason };
}

export interface Episode {
  scenario: string;
  seed: string;
  ai: string;
  status: "ok" | "error";
  candidate: unknown;
  quest: Quest | null;
}

function summary(rows: Episode[]) {
  const valid = rows.filter((r) => r.status === "ok");
  const metrics = computeQuestMetrics(valid.map((r) => r.quest));
  return {
    episodes: valid.length, errors: rows.length - valid.length, candidates: valid.filter((r) => r.candidate).length,
    quests: metrics.quests, pairs: metrics.pairs, frequency: metrics.questFrequency,
    D: metrics.diversity, N: metrics.averageInvolvement,
  };
}

export function questTables(scenario: string, rows: Episode[], architectures: string[]) {
  const groups = architectures.map((ai) => {
    const episodes = rows.filter((r) => r.ai === ai);
    return { ai, episodes, stats: summary(episodes) };
  });
  const gom = groups.find((g) => g.ai === "gom-htf");
  const bases = groups.filter((g) => g !== gom);
  function best(metric: "D" | "N") {
    const values = bases.flatMap(({ stats }) => stats[metric] === null ? [] : [stats[metric]]);
    const value = values.length ? Math.max(...values) : null;
    const names = bases.filter((g) => value !== null && g.stats[metric] === value).map((g) => g.ai);
    return { value, names: names.join("|"), available: values.length };
  }
  const d = best("D"), n = best("N");
  const quests = groups.map(({ ai, stats }) => {
    const dc = change(stats.D, d.value), nc = change(stats.N, n.value);
    return { scenario, ai, ...stats, baselines: bases.length,
      bestD: d.names, availableD: d.available, diffD: dc.difference, deltaDPercent: dc.percent, reasonD: dc.reason,
      bestN: n.names, availableN: n.available, diffN: nc.difference, deltaNPercent: nc.percent, reasonN: nc.reason };
  });
  const comparisons = gom ? bases.flatMap((base) => {
    const key = (r: Episode) => JSON.stringify([r.scenario, r.seed]);
    const baseWorlds = new Set(base.episodes.filter((r) => r.status === "ok" && r.quest).map(key));
    const shared = new Set(gom.episodes.filter((r) => r.status === "ok" && r.quest && baseWorlds.has(key(r))).map(key));
    const common = (group: typeof base) => summary(group.episodes.filter((r) => shared.has(key(r))));
    const commonGom = common(gom), commonBase = common(base);
    return (["D", "N", "frequency"] as const).map((metric) => {
      const paired = change(commonGom[metric], commonBase[metric]);
      return { scenario, baseline: base.ai, metric, gom: gom.stats[metric], base: base.stats[metric],
        ...change(gom.stats[metric], base.stats[metric]), sharedQuests: commonGom.quests,
        sharedGom: commonGom[metric], sharedBase: commonBase[metric], sharedPercent: paired.percent, sharedReason: paired.reason };
    });
  }) : [];
  return { quests, comparisons };
}

export type Attempt = ReturnType<typeof measureSearch>["attempt"];
export interface SearchPair { scenario: string; bfs: Attempt; "bfs-visited": Attempt }

export function median(times: number[]) {
  const sorted = [...times].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return (sorted[middle]! + sorted[Math.floor((sorted.length - 1) / 2)]!) / 2;
}

export function searchTable(scenario: string, pairs: SearchPair[], failedEpisodes: number, failedPairs: number) {
  const idle = pairs.filter((p) => p.bfs.status === "no_active_goal" && p["bfs-visited"].status === "no_active_goal").length;
  const satisfied = pairs.filter((p) => p.bfs.status === "already_satisfied" && p["bfs-visited"].status === "already_satisfied").length;
  const active = pairs.filter((p) => p.bfs.status !== p["bfs-visited"].status ||
    !["no_active_goal", "already_satisfied"].includes(p.bfs.status));
  const measured = active.filter((p) => p.bfs.calls || p["bfs-visited"].calls);
  const average = (values: number[]) => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
  const summarize = (mode: "bfs" | "bfs-visited") => {
    const rows = measured.map((p) => p[mode]);
    const times = rows.map((r) => r.buildMs);
    const successes = rows.filter((r) => r.status === "found" && r.length > 0 && r.withinDeadline !== false).length;
    const limits = rows.filter((r) => r.status === "depth_limit" || r.status === "expansion_limit").length;
    return { scenario, mode, failedEpisodes, failedPairs, idle, satisfied, blockedBeforeSearch: active.length - rows.length,
      attempts: rows.length, successes, successPercent: rows.length ? 100 * successes / rows.length : null,
      limits, meanExpansions: average(rows.map((r) => r.expansions)), meanBuildMs: average(times),
      minBuildMs: times.length ? Math.min(...times) : null, maxBuildMs: times.length ? Math.max(...times) : null,
      meanCalls: average(rows.map((r) => r.calls)), meanChecks: average(rows.map((r) => r.actionChecks)),
      meanDuplicates: average(rows.map((r) => r.duplicates)) };
  };
  const base = summarize("bfs"), visited = summarize("bfs-visited");
  const expansions = change(visited.meanExpansions, base.meanExpansions);
  const time = change(visited.meanBuildMs, base.meanBuildMs);
  return [base, visited].map((row) => ({ ...row,
    diffExpansions: row === visited ? expansions.difference : null,
    deltaExpansionsPercent: row === visited ? expansions.percent : null,
    reasonExpansions: row === visited ? expansions.reason : null,
    diffMs: row === visited ? time.difference : null, deltaTimePercent: row === visited ? time.percent : null,
    reasonTime: row === visited ? time.reason : null,
    differentOutcomes: measured.filter((p) => p.bfs.status !== p["bfs-visited"].status).length,
    differentPlans: measured.filter((p) => JSON.stringify(p.bfs.actions) !== JSON.stringify(p["bfs-visited"].actions)).length,
    differentCosts: measured.filter((p) => p.bfs.cost !== p["bfs-visited"].cost).length,
    differentDeadlines: measured.filter((p) => p.bfs.withinDeadline !== p["bfs-visited"].withinDeadline).length,
  }));
}
