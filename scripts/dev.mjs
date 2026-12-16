import { readFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const lockPath = resolve(process.cwd(), ".next-dev", "dev", "lock");
let server;

try {
  server = JSON.parse(readFileSync(lockPath, "utf8"));
} catch (error) {
  if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) {
    throw error;
  }
}

function isProcessRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    if (error.code === "EPERM") return true;
    throw error;
  }
}

if (
  server
  && Number.isSafeInteger(server.pid)
  && server.pid > 0
  && typeof server.appUrl === "string"
  && isProcessRunning(server.pid)
) {
  console.log(`Dev server already running at ${server.appUrl}. Reusing it.`);
  process.exit(0);
}

rmSync(resolve(process.cwd(), ".next-dev", "dev", "cache", "turbopack"), { recursive: true, force: true });

const nextCli = resolve(process.cwd(), "node_modules", "next", "dist", "bin", "next");
const result = spawnSync(process.execPath, [nextCli, "dev", ...process.argv.slice(2)], {
  stdio: "inherit",
  env: { ...process.env, NEXT_DIST_DIR: ".next-dev" },
});

if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
