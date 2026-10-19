import { execFileSync } from "node:child_process";
import { globSync } from "node:fs";
import { join } from "node:path";

// Only run compiled suites that still have a TypeScript source.
const suites = globSync("tests/**/*.test.ts").sort()
  .map((source) => join("dist", source.replace(/\.ts$/, ".js")));

if (suites.length === 0) throw new Error("No test suites found in tests/");

execFileSync(process.execPath, ["--test", ...suites], { stdio: "inherit" });
