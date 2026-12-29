#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { main } from "../packages/sdk/bin/blindfill.mjs";

export * from "../packages/sdk/bin/blindfill.mjs";

function isDirectRun() {
  if (typeof process.argv[1] !== "string" || !process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return pathToFileURL(process.argv[1]).href === import.meta.url;
  }
}

if (isDirectRun()) {
  const result = await main();
  if (result?.nymStarted) {
    process.exit(process.exitCode ?? 0);
  }
}
