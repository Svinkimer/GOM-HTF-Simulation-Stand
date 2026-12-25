import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { studyBatches, studyMatrix, type StudyConfig } from "../experiments/study.js";
import type { InitialConditions } from "../types.js";
import { readArchive } from "./archive.js";
import type { Episode, SearchPair } from "./tables.js";

function population({ world, turnOrder }: InitialConditions) {
  const { treasury, ...stocks } = world.settlement!.stocks;
  return { agents: world.agents, turnOrder, stocks, households: world.settlement!.households };
}

export function readStudy(run: string) {
  const read = (file: string) => JSON.parse(readFileSync(join(run, file), "utf8"));
  const { config, id, series }: { config: StudyConfig; id: string; series: string } = read("study.json");
  const summary = read("summary.json");
  const matrix = studyMatrix(config, series);
  const batches = studyBatches(config, series);
  if (summary.id !== id || !summary.finishedAt || summary.rows !== matrix.total.rows + matrix.warmup.rows) {
    throw new Error("Invalid study summary");
  }
  const episodes: Episode[] = [], pairs: SearchPair[] = [];
  const failedEpisodes: string[] = [], failedPairs: string[] = [];
  const worlds = new Map<string, ReturnType<typeof population>>();
  let environment: unknown, errors = 0;
  for (const batch of batches) {
    const dir = join(run, batch.id);
    const manifest = read(join(batch.id, "manifest.json"));
    environment ??= manifest.environment;
    if (manifest.id !== batch.id || manifest.series !== series || !isDeepStrictEqual(manifest.environment, environment) ||
        !isDeepStrictEqual(manifest.config, batch.config)) throw new Error("Invalid batch manifest: " + batch.id);
    errors += read(join(batch.id, "summary.json")).errors;
    const archive = readArchive(dir);
    for (const [seed, initial] of archive.worlds) {
      const current = population(initial);
      if (worlds.has(seed) && !isDeepStrictEqual(worlds.get(seed), current)) {
        throw new Error("World mismatch: " + batch.id + "/" + seed);
      }
      worlds.set(seed, current);
    }
    episodes.push(...archive.episodes.map((row) => ({ ...row, scenario: batch.id })));
    pairs.push(...archive.pairs.map((row) => ({ ...row, scenario: batch.id })));
    failedEpisodes.push(...archive.failedEpisodes.map(() => batch.id));
    failedPairs.push(...archive.failedPairs.map(() => batch.id));
  }
  if (summary.errors !== errors) throw new Error("Invalid error count");
  return { config: { ...config, scenarios: batches.map(({ id }) => id) }, series,
    episodes, pairs, failedEpisodes, failedPairs, searchModes: batches[0]!.config.searchModes! };
}
