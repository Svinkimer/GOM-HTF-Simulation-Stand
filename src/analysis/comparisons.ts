import type { SimulationResult } from "../types.js";
import type { Episode } from "./tables.js";

// Compare executed methods, not plan IDs, timing samples or display names.
// Keep the goal and recipient: two orders for different families are different choices.
export function methodSequence(main: Pick<SimulationResult, "actionResults">) {
  return main.actionResults.filter(({ success, action }) => success && action.actionType !== "move")
    .map(({ action }) => JSON.stringify([action.agentId, action.taskId, action.taskType, action.targetAgentIds,
      action.effects.map((effect) => effect.kind === "civic" ? effect.targetId : null)]));
}

export function pairedDifferences(left: Episode[], right: Episode[]) {
  const key = (r: Episode) => JSON.stringify([r.scenario, r.seed]);
  const rightByWorld = new Map(right.filter((r) => r.status === "ok").map((r) => [key(r), r]));
  const pairs = left.flatMap((r) => {
    const other = rightByWorld.get(key(r));
    return r.status === "ok" && other ? [[r, other] as const] : [];
  });
  const comparable = pairs.filter(([a, b]) => a.methods && b.methods);
  const outcomes = (r: Episode) => r.settlement?.checks.map((c) =>
    JSON.stringify([c.obstacle.taskId, c.reason, c.refusal.completed, c.trial.completed])).sort();
  const structures = (r: Episode) => (r.settlement?.quests ?? (r.quest ? [r.quest] : []))
    .map((q) => JSON.stringify(q.structure)).sort();
  const different = (a: unknown, b: unknown) => JSON.stringify(a) !== JSON.stringify(b);
  return {
    pairedWorlds: pairs.length, worldsWithMethods: comparable.length,
    differentMethods: comparable.filter(([a, b]) => different(a.methods, b.methods)).length,
    differentOutcomes: pairs.filter(([a, b]) => different(outcomes(a), outcomes(b))).length,
    differentStructures: pairs.filter(([a, b]) => different(structures(a), structures(b))).length,
    differentSharedStructures: pairs.filter(([a, b]) => structures(a).length && structures(b).length &&
      different(structures(a), structures(b))).length,
  };
}
