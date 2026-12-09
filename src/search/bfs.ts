import type { LocationId, SimAction } from "../types.js";
import { actionOptions, goalReached, stateKey, transition, type SearchState } from "./domain.js";

export type SearchMode = "bfs" | "bfs-visited";

export interface SearchLimits {
  maxDepth: number;
  maxExpansions: number;
}

export interface SearchStats {
  calls: number;
  expansions: number;
  actionChecks: number;
  cycles: number;
  duplicates: number;
}

export interface SearchResult {
  status: "already_satisfied" | "found" | "exhausted" | "depth_limit" | "expansion_limit";
  plan: SimAction[];
  stats: SearchStats;
}

interface Path {
  state: SearchState;
  plan: SimAction[];
  visitedOnLeg: Set<LocationId>;
}

// Each action takes one tick. Only moves are reversible in the local domain:
// after pickup, handover or completion the same location can be useful again.
export function bfs(initial: SearchState, limits: SearchLimits, mode: SearchMode = "bfs"): SearchResult {
  const { maxDepth, maxExpansions } = limits;
  if (!Number.isSafeInteger(maxDepth) || maxDepth < 0 || !Number.isSafeInteger(maxExpansions) || maxExpansions < 0) {
    throw new RangeError("maxDepth and maxExpansions must be non-negative integers");
  }
  const stats: SearchStats = { calls: 1, expansions: 0, actionChecks: 0, cycles: 0, duplicates: 0 };
  if (goalReached(initial)) return { status: "already_satisfied", plan: [], stats };

  const actor = initial.task.actor;
  const start = initial.world.agents[actor]!.locationId;
  const visited = mode === "bfs-visited" ? new Set([stateKey(initial)]) : undefined;
  let frontier: Path[] = [{ state: initial, plan: [], visitedOnLeg: new Set([start]) }];
  for (let depth = 0; frontier.length; depth++) {
    if (depth === maxDepth) return { status: "depth_limit", plan: [], stats };
    const following: Path[] = [];
    for (const path of frontier) {
      if (stats.expansions === maxExpansions) return { status: "expansion_limit", plan: [], stats };
      stats.expansions++;
      for (const action of actionOptions(path.state)) {
        stats.actionChecks++;
        const state = transition(path.state, action);
        if (!state) continue;
        const location = state.world.agents[actor]!.locationId;
        const moving = action.actionType === "move";
        if (moving && path.visitedOnLeg.has(location)) {
          stats.cycles++;
          continue;
        }
        if (goalReached(state)) return { status: "found", plan: [...path.plan, action], stats };
        if (visited) {
          const key = stateKey(state);
          if (visited.has(key)) {
            stats.duplicates++;
            continue;
          }
          visited.add(key);
        }
        const visitedOnLeg = moving ? new Set(path.visitedOnLeg) : new Set<LocationId>();
        visitedOnLeg.add(location);
        following.push({ state, plan: [...path.plan, action], visitedOnLeg });
      }
    }
    frontier = following;
  }
  return { status: "exhausted", plan: [], stats };
}
