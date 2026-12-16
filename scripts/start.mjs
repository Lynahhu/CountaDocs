import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import {
  getActiveServers,
  getNextCli,
  projectRoot,
  readCurrentBuild,
  writeActiveServers,
} from "./next-build-state.mjs";

const distDir = readCurrentBuild();
if (!existsSync(resolve(projectRoot, distDir))) {
  throw new Error(`Next.js build output "${distDir}" is missing. Run "npm run build" first.`);
}

const child = spawn(process.execPath, [getNextCli(), "start", ...process.argv.slice(2)], {
  cwd: projectRoot,
  env: { ...process.env, NEXT_DIST_DIR: distDir },
  stdio: "inherit",
});

let finished = false;
let server;
function finish(code) {
  if (finished) return;
  finished = true;

  if (server) {
    try {
      writeActiveServers(getActiveServers().filter((entry) => entry.id !== server.id));
    } catch (error) {
      console.error("Could not update the Next.js server registry:", error);
      process.exitCode = 1;
      return;
    }
  }

  process.exitCode = code;
}

child.on("error", (error) => {
  console.error("Could not start the Next.js production server:", error);
  finish(1);
});
child.on("exit", (code, signal) => {
  finish(code ?? (signal === "SIGINT" ? 130 : 1));
});

if (child.pid) {
  server = {
    id: randomUUID(),
    pid: child.pid,
    distDir,
    startedAt: new Date().toISOString(),
  };

  try {
    writeActiveServers([...getActiveServers(), server]);
  } catch (error) {
    child.kill();
    throw error;
  }
}

process.on("SIGINT", () => {
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGINT");
});
process.on("SIGTERM", () => {
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
});
