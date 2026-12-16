import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import {
  getActiveServers,
  getNextCli,
  projectRoot,
  writeCurrentBuild,
} from "./next-build-state.mjs";

const activeServers = getActiveServers();
const buildId = `production-${Date.now()}-${process.pid}-${randomUUID().slice(0, 8)}`;
const distDir = activeServers.length > 0 ? `.next-builds/${buildId}` : ".next";
const temporaryTsconfig = activeServers.length > 0
  ? `.tsconfig-next-build-${randomUUID()}.json`
  : null;

if (distDir === ".next") {
  rmSync(resolve(projectRoot, ".next", "cache", "turbopack"), { recursive: true, force: true });
}

if (activeServers.length > 0) {
  console.log(`A production server is running; building into ${distDir} to preserve its assets.`);

  const projectTsconfig = JSON.parse(readFileSync(resolve(projectRoot, "tsconfig.json"), "utf8"));
  const include = Array.isArray(projectTsconfig.include) ? projectTsconfig.include : [];
  writeFileSync(resolve(projectRoot, temporaryTsconfig), `${JSON.stringify({
    extends: "./tsconfig.json",
    include: [...new Set([
      ...include,
      `${distDir}/types/**/*.ts`,
      `${distDir}/dev/types/**/*.ts`,
    ])],
  }, null, 2)}\n`);
}

let result;
try {
  result = spawnSync(process.execPath, [getNextCli(), "build"], {
    cwd: projectRoot,
    env: {
      ...process.env,
      NEXT_DIST_DIR: distDir,
      ...(temporaryTsconfig ? { NEXT_TSCONFIG_PATH: temporaryTsconfig } : {}),
    },
    stdio: "inherit",
  });
} finally {
  if (temporaryTsconfig) {
    rmSync(resolve(projectRoot, temporaryTsconfig), { force: true });
  }
}

if (result.error) {
  if (activeServers.length > 0) {
    rmSync(resolve(projectRoot, distDir), { recursive: true, force: true });
  }
  throw result.error;
}

if (result.status !== 0) {
  if (activeServers.length > 0) {
    rmSync(resolve(projectRoot, distDir), { recursive: true, force: true });
  }
  process.exitCode = result.status ?? 1;
} else {
  writeCurrentBuild(distDir);

  const retainedBuilds = new Set([
    distDir,
    ...activeServers.map((server) => server.distDir),
  ]);
  const buildsDirectory = resolve(projectRoot, ".next-builds");

  try {
    for (const entry of readdirSync(buildsDirectory, { withFileTypes: true })) {
      const generatedBuild = `.next-builds/${entry.name}`;
      if (
        entry.isDirectory()
        && /^production-\d+-\d+-[a-f0-9]{8}$/.test(entry.name)
        && !retainedBuilds.has(generatedBuild)
      ) {
        rmSync(resolve(buildsDirectory, entry.name), { recursive: true, force: true });
      }
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}
