import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readArchive } from "../src/analysis/archive.js";
import { runBatch } from "../src/experiments/batch.js";

test("paired batches reproduce the CSV reports from raw measurements without warmup", (t) => {
  const root = mkdtempSync(join(tmpdir(), "quest-pilot-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { dir, errors } = runBatch({
    phase: "smoke", scenarios: ["medicine-control", "medicine-shortage", "medicine-storekeeper"],
    architectures: ["scripted", "gom-htf"], warmupSeeds: ["warmup-test"], seeds: ["smoke-test"],
    iterations: 18, gomMode: "bfs-visited", limits: { maxDepth: 16, maxExpansions: 256 }, searchRepeats: 2,
  }, "sample", root);
  assert.equal(errors, 0);
  const { episodes, pairs } = readArchive(dir);
  assert.equal(episodes.length, 6);
  assert.ok(pairs.length > 0);
  assert.ok(pairs.every((pair) => pair.modes.bfs?.status === pair.modes["bfs-visited"]?.status));
  assert.ok(pairs.some((pair) => pair.inactive));
  assert.ok(pairs.some((pair) => pair.modes["direct-neighbor"]?.status === "found" && !pair.modes["direct-neighbor"].calls));
  const analyze = (folder: string) => {
    const out = join(dir, folder);
    execFileSync(process.execPath, ["dist/src/analysis/run.js", "--run", dir, "--out", out]);
    return ["quests", "comparisons", "search", "novelty"].map((name) => readFileSync(join(out, name + ".csv"), "utf8"));
  };
  const tables = analyze("first");
  assert.deepEqual(analyze("second"), tables);
  const [header, ...rows] = tables[0]!.trim().split("\n");
  const gom = rows.find((row) => row.startsWith("all,gom-htf,"))!.split(",");
  const value = (column: string) => Number(gom[header!.split(",").indexOf(column)]);
  assert.equal(value("episodes"), 3);
  assert.equal(value("frequency"), 2 / 3);
  assert.equal(value("D"), 0.25);
  assert.match(tables[1]!, /^all,scripted,D,/m);
  assert.match(tables[2]!, /^all,bfs-visited,0,0,/m);
  assert.match(tables[3]!, /^all,gom-htf,medicine-shortage,smoke-test,1,1,true,,true$/m);
  assert.match(tables[3]!, /^all,gom-htf,medicine-storekeeper,smoke-test,1,2,false,0.25,true$/m);
});

test("settlement measurements retain active snapshots only and reject damaged archives", (t) => {
  const root = mkdtempSync(join(tmpdir(), "quest-f08-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { dir, errors } = runBatch({
    phase: "smoke", scenarios: ["settlement"], architectures: ["gom-htf"], warmupSeeds: ["warmup-f08"], seeds: ["F07"],
    iterations: 34, gomMode: "bfs", limits: { maxDepth: 16, maxExpansions: 256 }, searchRepeats: 1,
    searchModes: ["bfs", "direct-neighbor"],
    settlement: { threatTicks: [2], treasury: 1, householdStock: { money: 0, tools: 1 },
      warehouseStock: { weapons: 1, wood: 0, medicine: 1 }, illnesses: [], medicineRestocks: [],
      harvestInterval: 18, householdFood: [0, 0] },
  }, "sample", root);
  assert.equal(errors, 0);
  const archive = readArchive(dir);
  assert.equal(archive.episodes.length, 1);
  assert.equal(archive.episodes[0]!.settlement!.quests.length, 1);
  assert.deepEqual(archive.episodes[0]!.outcomes, {
    tasks: 22, blockedTasks: 2, observedBlockedTasks: 2, resolvedBlockedTasks: 1,
    dueObligations: 20, onTimeObligations: 19,
  });
  assert.deepEqual(archive.searchModes, ["bfs", "direct-neighbor"]);
  assert.equal(archive.pairs.length, 34 * 16);
  const analyze = (folder: string) => {
    const out = join(dir, folder);
    execFileSync(process.execPath, ["dist/src/analysis/run.js", "--run", dir, "--out", out]);
    return ["quests", "search"].map((name) => readFileSync(join(out, name + ".csv"), "utf8"));
  };
  const csv = analyze("first");
  assert.deepEqual(analyze("second"), csv);
  const [header, row] = csv[0]!.split("\n");
  const column = (key: string) => Number(row!.split(",")[header!.split(",").indexOf(key)]);
  assert.equal(column("episodes"), 1);
  assert.equal(column("obstacles"), 2);
  assert.equal(column("candidates"), 1);
  assert.equal(column("quests"), 1);
  assert.equal(column("N"), 4);
  assert.equal(column("questsPer100Ticks"), 100 / 34);
  assert.equal(column("obstacleRate"), 1);
  assert.equal(column("blockedTaskRate"), 2 / 22);
  assert.equal(column("blockedResolutionRate"), 1 / 2);
  assert.equal(column("onTimeRate"), 19 / 20);
  assert.equal(column("autonomy"), 0);
  assert.equal(column("helpChangedOutcomeRate"), 1);
  assert.equal(column("noveltyCount"), 0);
  assert.equal(row!.split(",")[header!.split(",").indexOf("novelty")], "");
  const episodePath = join(dir, "smoke", "architectures", "episodes.jsonl");
  const rawEpisode = readFileSync(episodePath, "utf8");
  const truncated = JSON.parse(rawEpisode);
  truncated.main.obstacles.pop();
  writeFileSync(episodePath, JSON.stringify(truncated) + "\n");
  assert.throws(() => readArchive(dir), /Несогласованные данные/);
  writeFileSync(episodePath, rawEpisode);
  const path = join(dir, "smoke", "search", "requests.jsonl");
  const text = readFileSync(path, "utf8");
  const lines = text.trimEnd().split("\n");
  const entries = lines.map((line) => JSON.parse(line));
  assert.ok(entries.some((entry) => entry.request?.world));
  assert.ok(entries.some((entry) => entry.inactive && !entry.request));
  assert.ok(entries.every((entry) => entry.request ? !!entry.request.world : !entry.inactive.world));
  for (const damaged of [lines[0] + "\n" + text, lines.slice(1).join("\n") + "\n", text.slice(0, -1)]) {
    writeFileSync(path, damaged);
    assert.throws(() => readArchive(dir));
  }
  writeFileSync(path, text);
  const attempts = join(dir, "smoke", "search", "attempts.jsonl");
  const original = readFileSync(attempts, "utf8");
  writeFileSync(attempts, original + original.split("\n")[0] + "\n");
  assert.throws(() => readArchive(dir), /Дубликат/);
  writeFileSync(attempts, original);
  assert.deepEqual(readArchive(dir), archive);
});
