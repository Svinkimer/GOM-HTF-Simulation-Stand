import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { runBatch } from "./batch.js";
import { runStudy, studyMatrix } from "./study.js";

try {
  const { values } = parseArgs({ options: {
    config: { type: "string" },
    id: { type: "string" },
    out: { type: "string", default: "runs" },
    series: { type: "string", default: "both" },
    matrix: { type: "boolean" },
    help: { type: "boolean" },
  } });
  if (values.help) {
    console.log("npm run experiment -- [--config=experiments/pilot.json] [--id=run-01] [--out=runs] [--series=architectures|search|both] [--matrix]");
    console.log("npm run experiment -- --config=experiments/settlement/main.json --matrix");
  } else {
    const path = values.config ?? (values.matrix ? "experiments/settlement/main.json" : "experiments/pilot.json");
    const config = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
    if (values.matrix) {
      console.log(JSON.stringify(studyMatrix(config, values.series), null, 2));
    } else {
      const id = values.id ?? new Date().toISOString().replaceAll(":", "-");
      const run = "conditions" in config ? runStudy : runBatch;
      const result = run(config, id, values.out, values.series);
      console.log(`Результаты в ${result.dir}. Записей с учётом прогрева: ${result.rows}, ошибок: ${result.errors}.`);
      if (result.errors) process.exitCode = 1;
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
