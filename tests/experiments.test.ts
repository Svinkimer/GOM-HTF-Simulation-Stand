import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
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
  assert.ok(pairs.every((pair) => pair.bfs.status === pair["bfs-visited"].status));
  const analyze = (folder: string) => {
    const out = join(dir, folder);
    execFileSync(process.execPath, ["dist/src/analysis/run.js", "--run", dir, "--out", out]);
    return ["quests", "comparisons", "search"].map((name) => readFileSync(join(out, name + ".csv"), "utf8"));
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
});
