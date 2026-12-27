import "./environment.mjs";
import { resolve } from "node:path";

if (["start", "restart"].includes(process.argv[2])) {
  const { config, assertNoOperatorHold, isNona } = await import("../src/config.ts");
  assertNoOperatorHold();
  console.log(JSON.stringify({ workDir: config.workDir, isNona, parallel: config.maxParallel,
    provider: config.provider, cpuAffinityMask: config.cpuAffinityMask }));
} else {
  // Status and stop remain available even when startup is held or settings are invalid.
  console.log(JSON.stringify({ workDir: resolve(process.env.NONA_WORKDIR || ".nona") }));
}
