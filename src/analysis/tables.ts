import { episodeMetrics, type MeasuredQuest } from "../quests/metrics.js";
import type { SettlementReport } from "../quests/replay.js";
import type { InactiveRequest, measureSearch } from "../experiments/search.js";
import type { SearchMode } from "../search/bfs.js";
import { pairedDifferences } from "./comparisons.js";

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
  quest: MeasuredQuest | null;
  main?: { config: { iterations: number } };
  methods?: string[];
  settlement?: Pick<SettlementReport, "totalObstacles" | "checks" | "quests" | "firstObstacle">;
}

function observed(row: Episode) {
  return row.settlement?.quests ?? (row.quest ? [row.quest] : []);
}

function summary(rows: Episode[]) {
  const valid = rows.filter((r) => r.status === "ok");
  const metrics = episodeMetrics(valid.map((r) => ({ quests: observed(r), ticks: r.main?.config.iterations ?? 0 })));
  const total = (count: (r: Episode) => number) => valid.reduce((sum, r) => sum + count(r), 0);
  const firstQuests = total((r) => Number(r.settlement ? r.settlement.firstObstacle?.reason === "help_changed_outcome" : !!r.quest));
  return {
    episodes: valid.length, errors: rows.length - valid.length, ticks: metrics.ticks, episodesWithQuest: metrics.withQuest,
    obstacles: total((r) => r.settlement?.totalObstacles ?? Number(!!r.candidate)),
    candidates: total((r) => r.settlement?.checks.length ?? Number(!!r.candidate)),
    quests: metrics.quests, pairs: metrics.pairs, frequency: metrics.questFrequency,
    questsPer100Ticks: metrics.questsPer100Ticks, firstQuests, firstFrequency: valid.length ? firstQuests / valid.length : null,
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
    const baseWorlds = new Set(base.episodes.filter((r) => r.status === "ok" && observed(r).length).map(key));
    const shared = new Set(gom.episodes.filter((r) => r.status === "ok" && observed(r).length && baseWorlds.has(key(r))).map(key));
    const common = (group: typeof base) => summary(group.episodes.filter((r) => shared.has(key(r))));
    const commonGom = common(gom), commonBase = common(base);
    const differences = pairedDifferences(gom.episodes, base.episodes);
    return (["D", "N", "frequency", "questsPer100Ticks"] as const).map((metric) => {
      const paired = change(commonGom[metric], commonBase[metric]);
      return { scenario, baseline: base.ai, metric, gom: gom.stats[metric], base: base.stats[metric],
        ...change(gom.stats[metric], base.stats[metric]), ...differences, sharedEpisodes: shared.size,
        sharedQuests: commonGom.quests, sharedBaseQuests: commonBase.quests,
        sharedGom: commonGom[metric], sharedBase: commonBase[metric], sharedPercent: paired.percent, sharedReason: paired.reason };
    });
  }) : [];
  return { quests, comparisons };
}

export type Attempt = ReturnType<typeof measureSearch>["attempt"];

export interface SearchPair {
  scenario: string;
  seed: string;
  attemptId: number;
  modes: Partial<Record<SearchMode, Attempt>>;
  inactive?: InactiveRequest["status"];
  technical: SearchMode[];
}

export function median(times: number[]) {
  const sorted = [...times].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return (sorted[middle]! + sorted[Math.floor((sorted.length - 1) / 2)]!) / 2;
}

function measured(row: Attempt) {
  return ["found", "invalid_plan", "goal_changed", "exhausted", "depth_limit", "expansion_limit"].includes(row.status);
}

function success(row: Attempt) {
  return row.status === "found" && row.length > 0 && row.withinDeadline !== false &&
    row.verification?.valid !== false && !row.changedGoal;
}

function average(values: number[]) {
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
}

function rate(rows: Attempt[]) {
  return rows.length ? 100 * rows.filter(success).length / rows.length : null;
}

export function searchTable(scenario: string, pairs: SearchPair[], failedEpisodes: number, failedPairs: number,
                            modes: readonly SearchMode[]) {
  const comparisons: { mode: SearchMode; baseline: SearchMode | null }[] =
    modes.map((mode) => ({ mode, baseline: mode !== "bfs" && modes.includes("bfs") ? "bfs" : null }));
  if (modes.includes("direct") && modes.includes("direct-neighbor")) {
    comparisons.push({ mode: "direct-neighbor", baseline: "direct" });
  }
  return comparisons.map(({ mode, baseline }) => {
    const rows = pairs.flatMap((p) => p.modes[mode] ? [p.modes[mode]!] : []);
    const count = (status: string) => pairs.filter((p) => (p.inactive ?? p.modes[mode]?.status) === status).length;
    const active = rows.filter(measured);
    const times = active.map((r) => r.buildMs);
    const meanBuildMs = average(times);
    const idle = count("no_active_goal"), satisfied = count("already_satisfied");
    const technical = pairs.filter((p) => p.technical.includes(mode)).length;
    const paired = baseline ? pairs.flatMap((p) => {
      const current = p.modes[mode], base = p.modes[baseline];
      return current && base && measured(current) && measured(base) ? [{ current, base }] : [];
    }) : [];
    const left = paired.map((p) => p.current), right = paired.map((p) => p.base);
    const delta = (field: "expansions" | "buildMs") =>
      change(average(left.map((r) => r[field])), average(right.map((r) => r[field])));
    const expansions = delta("expansions"), time = delta("buildMs");
    return { scenario, mode, failedEpisodes, failedPairs, idle, satisfied,
      blockedBeforeSearch: pairs.length - idle - satisfied - technical - active.length,
      attempts: active.length, successes: active.filter(success).length, successPercent: rate(active),
      technical, invalidPlans: count("invalid_plan"), exhausted: count("exhausted"), changedGoals: count("goal_changed"),
      zeroCallSuccesses: active.filter((r) => success(r) && !r.calls).length,
      completedGoals: active.filter((r) => success(r) && r.verification?.reached).length,
      limits: count("depth_limit") + count("expansion_limit"),
      limitStops: active.reduce((sum, r) => sum + (r.limitStops ?? Number(r.status === "depth_limit" || r.status === "expansion_limit")), 0),
      meanExpansions: average(active.map((r) => r.expansions)),
      meanBuildMs, minBuildMs: times.length ? Math.min(...times) : null, maxBuildMs: times.length ? Math.max(...times) : null,
      stdBuildMs: meanBuildMs === null ? null : Math.sqrt(average(times.map((t) => (t - meanBuildMs) ** 2))!),
      meanCalls: average(active.map((r) => r.calls)), meanChecks: average(active.map((r) => r.actionChecks)),
      meanDirectChecks: average(active.map((r) => r.directChecks ?? 0)), meanDuplicates: average(active.map((r) => r.duplicates)),
      baseline, pairedAttempts: paired.length, pairedSuccessPercent: rate(left), baselineSuccessPercent: rate(right),
      diffExpansions: expansions.difference, deltaExpansionsPercent: expansions.percent,
      reasonExpansions: baseline ? expansions.reason : null, diffMs: time.difference, deltaTimePercent: time.percent,
      reasonTime: baseline ? time.reason : null,
      differentOutcomes: paired.filter(({ current, base }) => current.status !== base.status).length,
      differentGoals: paired.filter(({ current, base }) => current.taskId !== base.taskId).length,
      differentPlans: paired.filter(({ current, base }) => JSON.stringify(current.actions) !== JSON.stringify(base.actions)).length,
      differentCosts: paired.filter(({ current, base }) => current.cost !== base.cost).length,
      differentDeadlines: paired.filter(({ current, base }) => current.withinDeadline !== base.withinDeadline).length,
    };
  });
}
