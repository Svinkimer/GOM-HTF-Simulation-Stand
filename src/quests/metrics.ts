import { normalizedSequenceDistance } from "../metrics.js";
import type { Quest } from "./generator.js";
import type { Situation } from "./situations.js";

export type QuestStep = Situation["cause"] | "blockage" | "handover" | "delivery";

// The generator has already linked the obstacle, pickup and delivery to their events.
// Only a handover adds another actor's action to the delivery.
export function questStructure(quest: Pick<Quest, "obstacle" | "assistance">): QuestStep[] {
  const steps: QuestStep[] = [quest.obstacle.cause, "blockage"];
  if (quest.assistance.pickup === "handover") steps.push("handover");
  steps.push("delivery");
  return steps;
}

// One observation per simulated episode of a single architecture, including those without a quest.
export function computeQuestMetrics(episodes: readonly (Quest | null)[]) {
  const quests = episodes.filter((quest) => quest !== null);
  let distance = 0;
  let pairs = 0;
  let participants = 0;
  for (const [index, quest] of quests.entries()) {
    participants += quest.involvement.count;
    for (let j = 0; j < index; j++) {
      distance += normalizedSequenceDistance(quest.structure, quests[j]!.structure);
      pairs++;
    }
  }
  return {
    episodes: episodes.length,
    quests: quests.length,
    pairs,
    diversity: pairs ? distance / pairs : null,
    averageInvolvement: quests.length ? participants / quests.length : null,
    questFrequency: episodes.length ? quests.length / episodes.length : null,
  };
}
