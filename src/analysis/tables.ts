import { episodeMetrics, meanNovelty, type MeasuredQuest } from "../quests/metrics.js";
import type { SettlementReport } from "../quests/replay.js";
import type { InactiveRequest, measureSearch } from "../experiments/search.js";
import type { SearchMode } from "../search/bfs.js";
import { pairedDifferences } from "./comparisons.js";
import type { settlementOutcomes } from "./decisions.js";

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
  outcomes?: ReturnType<typeof settlementOutcomes>;
  settlement?: Pick<SettlementReport, "totalObstacles" | "checks" | "quests" | "firstObstacle">;
}

function observed(row: Episode) {
  return row.settlement?.quests ?? (row.quest ? [row.quest] : []);
}

function ratio(n: Value, d: Value) {
  return n !== null && d ? n / d : null;
}

function worldKey(row: Episode) {
  return JSON.stringify([row.scenario, row.seed]);
}

function compareWorlds(a: Episode, b: Episode) {
  const left = worldKey(a), right = worldKey(b);
  return left < right ? -1 : left > right ? 1 : 0;
}

function summary(rows: Episode[]) {
  // Use the same order even when the input rows are shuffled. The order of
  // checks inside a world is the order in which the simulator offered them.
  const valid = rows.filter((r) => r.status === "ok").sort(compareWorlds);
  const metrics = episodeMetrics(valid.map((r) => ({ quests: observed(r), ticks: r.main?.config.iterations ?? 0 })));
  const total = (count: (r: Episode) => number) => valid.reduce((sum, r) => sum + count(r), 0);
  const hasOutcomes = valid.length > 0 && valid.every((r) => r.outcomes);
  const count = (key: keyof NonNullable<Episode["outcomes"]>) => hasOutcomes ? total((r) => r.outcomes![key]) : null;
  const tasks = count("tasks"), blockedTasks = count("blockedTasks"), observedBlockedTasks = count("observedBlockedTasks");
  const resolvedBlockedTasks = count("resolvedBlockedTasks"), dueObligations = count("dueObligations");
  const onTimeObligations = count("onTimeObligations");
  const candidates = total((r) => r.settlement?.checks.length ?? Number(!!r.candidate));
  const independentSuccesses = valid.length && valid.every((r) => r.settlement)
    ? total((r) => r.settlement!.checks.filter((c) => c.reason === "independent_success").length) : null;
  const episodesWithObstacles = total((r) => Number(r.settlement ? r.settlement.totalObstacles > 0 : !!r.candidate));
  const firstQuests = total((r) => Number(r.settlement ? r.settlement.firstObstacle?.reason === "help_changed_outcome" : !!r.quest));
  const stats = {
    episodes: valid.length, errors: rows.length - valid.length, ticks: metrics.ticks, episodesWithQuest: metrics.withQuest,
    obstacles: total((r) => r.settlement?.totalObstacles ?? Number(!!r.candidate)),
    episodesWithObstacles, obstacleRate: ratio(episodesWithObstacles, valid.length),
    tasks, blockedTasks, blockedTaskRate: ratio(blockedTasks, tasks),
    observedBlockedTasks, resolvedBlockedTasks, blockedResolutionRate: ratio(resolvedBlockedTasks, observedBlockedTasks),
    dueObligations, onTimeObligations, onTimeRate: ratio(onTimeObligations, dueObligations),
    candidates, independentSuccesses, autonomy: ratio(independentSuccesses, candidates),
    helpChangedOutcomeRate: ratio(metrics.quests, candidates),
    quests: metrics.quests, pairs: metrics.pairs, frequency: metrics.questFrequency,
    questsPer100Ticks: metrics.questsPer100Ticks, firstQuests, firstFrequency: ratio(firstQuests, valid.length),
    D: metrics.diversity, DWithoutTravel: metrics.diversityWithoutTravel, N: metrics.averageInvolvement,
  };
  const order = valid.flatMap((r) => observed(r).map((_, i) => ({ condition: r.scenario, seed: r.seed, questInEpisode: i + 1 })));
  return { stats, order, scores: metrics.noveltyByQuest };
}

export function questTables(scenario: string, rows: Episode[], architectures: string[]) {
  const groups = architectures.map((ai) => {
    const episodes = rows.filter((r) => r.ai === ai);
    return { ai, episodes, ...summary(episodes) };
  });
  const noveltyQuests = groups.length ? Math.min(...groups.map((g) => g.stats.quests)) : 0;
  const novelty = groups.flatMap(({ ai, order, scores }) => order.map((quest, index) => ({
    scenario, ai, ...quest, position: index + 1, isFirst: index === 0, novelty: scores[index],
    inCommonSample: index < noveltyQuests,
  })));
  const gom = groups.find((g) => g.ai === "gom-htf");
  const bases = groups.filter((g) => g !== gom);
  function best(metric: "D" | "DWithoutTravel" | "N") {
    const values = bases.flatMap(({ stats }) => stats[metric] === null ? [] : [stats[metric]]);
    const value = values.length ? Math.max(...values) : null;
    const names = bases.filter((g) => value !== null && g.stats[metric] === value).map((g) => g.ai);
    return { value, names: names.join("|"), available: values.length };
  }
  const d = best("D"), withoutTravel = best("DWithoutTravel"), n = best("N");
  const quests = groups.map(({ ai, stats, scores }) => {
    const dc = change(stats.D, d.value), tc = change(stats.DWithoutTravel, withoutTravel.value), nc = change(stats.N, n.value);
    return { scenario, ai, ...stats, baselines: bases.length,
      noveltyQuests, noveltyCount: Math.max(0, noveltyQuests - 1), novelty: meanNovelty(scores, noveltyQuests),
      bestD: d.names, availableD: d.available, diffD: dc.difference, deltaDPercent: dc.percent, reasonD: dc.reason,
      bestDWithoutTravel: withoutTravel.names, availableDWithoutTravel: withoutTravel.available,
      diffDWithoutTravel: tc.difference, deltaDWithoutTravelPercent: tc.percent, reasonDWithoutTravel: tc.reason,
      bestN: n.names, availableN: n.available, diffN: nc.difference, deltaNPercent: nc.percent, reasonN: nc.reason };
  });
  const comparisons = gom ? bases.flatMap((base) => {
    const baseWorlds = new Set(base.episodes.filter((r) => r.status === "ok" && observed(r).length).map(worldKey));
    const shared = new Set(gom.episodes.filter((r) => r.status === "ok" && observed(r).length && baseWorlds.has(worldKey(r))).map(worldKey));
    const common = (group: typeof base) => summary(group.episodes.filter((r) => shared.has(worldKey(r))));
    const commonGom = common(gom), commonBase = common(base);
    const differences = pairedDifferences(gom.episodes, base.episodes);
    const size = Math.min(gom.stats.quests, base.stats.quests);
    const sharedSize = Math.min(commonGom.stats.quests, commonBase.stats.quests);
    const metrics = ["D", "N", "frequency", "questsPer100Ticks", "DWithoutTravel", "novelty",
      "autonomy", "helpChangedOutcomeRate", "obstacleRate", "blockedTaskRate", "blockedResolutionRate", "onTimeRate"] as const;
    return metrics.map((metric) => {
      const value = (group: ReturnType<typeof summary>, n: number) =>
        metric === "novelty" ? meanNovelty(group.scores, n) : group.stats[metric];
      const left = value(gom, size), right = value(base, size);
      const sharedGom = value(commonGom, sharedSize), sharedBase = value(commonBase, sharedSize);
      const paired = change(sharedGom, sharedBase);
      return { scenario, baseline: base.ai, metric, gom: left, base: right,
        ...change(left, right), ...differences, sharedEpisodes: shared.size,
        sharedQuests: commonGom.stats.quests, sharedBaseQuests: commonBase.stats.quests,
        sharedGom, sharedBase, sharedPercent: paired.percent, sharedReason: paired.reason,
        sampleQuests: metric === "novelty" ? size : null, sharedSampleQuests: metric === "novelty" ? sharedSize : null };
    });
  }) : [];
  return { quests, comparisons, novelty };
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
