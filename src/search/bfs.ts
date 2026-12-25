import type { LocationId, SimAction } from "../types.js";
import { actionOptions, goalReached, stateKey, transition, type SearchState } from "./domain.js";

export type SearchMode = "bfs" | "bfs-visited" | "direct" | "direct-neighbor";

export interface SearchLimits {
  maxDepth: number;
  maxExpansions: number;
  maxAttemptWork?: number;
}

export interface SearchStats {
  calls: number;
  directChecks: number;
  expansions: number;
  actionChecks: number;
  cycles: number;
  duplicates: number;
}

export type SearchResult = {
  plan: SimAction[];
  stats: SearchStats;
} & (
  | { status: "already_satisfied" | "found"; finalState: SearchState }
  | { status: "exhausted" | "depth_limit" | "expansion_limit"; finalState?: never }
);

interface Path {
  state: SearchState;
  plan: SimAction[];
  visitedOnLeg: Set<LocationId>;
}

const localDomain = { actionOptions, transition };
type SearchDomain = typeof localDomain;

function directAction(initial: SearchState, mode: SearchMode, domain: SearchDomain): SimAction | undefined {
  const { goal } = initial.task;
  if (goal.kind === "agentAt") {
    if (mode !== "direct-neighbor") return;
    return domain.actionOptions(initial).find((a) => a.actionType === "move" && a.targetLocationId === goal.locationId);
  }
  const options = domain.actionOptions(initial);
  if (options.length === 1 && options[0]!.actionType !== "move") return options[0];
}

// A control problem can supply its own legal actions without widening the
// settlement's action catalogue. The queue, goal and state key are shared.
export function search(initial: SearchState, limits: SearchLimits, mode: SearchMode = "bfs",
                       domain: SearchDomain = localDomain): SearchResult {
  const direct = mode === "direct" || mode === "direct-neighbor";
  const stats = { calls: direct ? 0 : 1, directChecks: 0, expansions: 0, actionChecks: 0, cycles: 0, duplicates: 0 };
  const { maxDepth, maxExpansions, maxAttemptWork } = limits;
  if (maxAttemptWork !== undefined && (!Number.isSafeInteger(maxAttemptWork) || maxAttemptWork < 0)) {
    throw new RangeError("maxAttemptWork must be a non-negative integer");
  }
  if (!Number.isSafeInteger(maxDepth) || maxDepth < 0 || !Number.isSafeInteger(maxExpansions) || maxExpansions < 0) {
    throw new RangeError("maxDepth and maxExpansions must be non-negative integers");
  }
  if (goalReached(initial)) return { status: "already_satisfied", plan: [], stats, finalState: initial };
  if (!maxDepth) return { status: "depth_limit", plan: [], stats };
  if (!maxExpansions || maxAttemptWork === 0) return { status: "expansion_limit", plan: [], stats };
  if (direct) {
    const action = directAction(initial, mode, domain);
    if (action) {
      stats.directChecks++;
      const next = domain.transition(initial, action);
      if (next && goalReached(next)) return { status: "found", plan: [action], stats, finalState: next };
    }
    stats.calls++;
  }
  const remaining = (maxAttemptWork ?? Infinity) - stats.directChecks;
  return breadthFirst(initial, { maxDepth, maxExpansions: Math.min(maxExpansions, remaining) },
    mode === "bfs-visited", stats, domain);
}

// Keep the original entry point for callers that explicitly request BFS.
export { search as bfs };

function breadthFirst(initial: SearchState, limits: SearchLimits, deduplicate: boolean,
                      stats: SearchStats, domain: SearchDomain): SearchResult {
  const { maxDepth, maxExpansions } = limits;

  const actor = initial.task.actor;
  const start = initial.world.agents[actor]!.locationId;
  const firstLeg = new Set([start]);
  const visited = deduplicate ? new Set([stateKey(initial, firstLeg)]) : undefined;
  let frontier: Path[] = [{ state: initial, plan: [], visitedOnLeg: firstLeg }];
  for (let depth = 0; frontier.length; depth++) {
    if (depth === maxDepth) return { status: "depth_limit", plan: [], stats };
    const following: Path[] = [];
    for (const path of frontier) {
      if (stats.expansions === maxExpansions) return { status: "expansion_limit", plan: [], stats };
      stats.expansions++;
      for (const action of domain.actionOptions(path.state)) {
        stats.actionChecks++;
        const state = domain.transition(path.state, action);
        if (!state) continue;
        const location = state.world.agents[actor]!.locationId;
        const moving = action.actionType === "move";
        if (moving && path.visitedOnLeg.has(location)) {
          stats.cycles++;
          continue;
        }
        if (goalReached(state)) return { status: "found", plan: [...path.plan, action], stats, finalState: state };
        // A non-move starts a new leg. Different forbidden returns can leave
        // different legal continuations even at the same location and tick.
        const visitedOnLeg = moving ? new Set(path.visitedOnLeg) : new Set<LocationId>();
        visitedOnLeg.add(location);
        if (visited) {
          const key = stateKey(state, visitedOnLeg);
          if (visited.has(key)) {
            stats.duplicates++;
            continue;
          }
          visited.add(key);
        }
        following.push({ state, plan: [...path.plan, action], visitedOnLeg });
      }
    }
    frontier = following;
  }
  return { status: "exhausted", plan: [], stats };
}
