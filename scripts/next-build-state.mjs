import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

export const projectRoot = process.cwd();
const runtimeDirectory = resolve(projectRoot, ".next-runtime");
const activeServersFile = resolve(runtimeDirectory, "active-servers.json");
const currentBuildFile = resolve(runtimeDirectory, "current-build.json");

export function getNextCli() {
  return resolve(projectRoot, "node_modules", "next", "dist", "bin", "next");
}

export function isProcessRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    if (error.code === "EPERM") return true;
    throw error;
  }
}

function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return fallback;
    throw error;
  }
}

export function getActiveServers() {
  const servers = readJson(activeServersFile, []);

  if (!Array.isArray(servers)) {
    throw new TypeError(`Invalid Next.js server registry: ${activeServersFile}`);
  }

  for (const server of servers) {
    if (
      !server
      || typeof server.id !== "string"
      || !Number.isSafeInteger(server.pid)
      || server.pid <= 0
      || typeof server.distDir !== "string"
    ) {
      throw new TypeError(`Invalid entry in Next.js server registry: ${activeServersFile}`);
    }
  }

  return servers.filter((server) => isProcessRunning(server.pid));
}

export function readCurrentBuild() {
  const build = readJson(currentBuildFile, null);
  if (build === null) return ".next";

  const distDir = build.distDir;
  if (typeof distDir !== "string" || !distDir.trim() || isAbsolute(distDir)) {
    throw new TypeError(`Invalid Next.js build location: ${currentBuildFile}`);
  }

  const relativePath = relative(projectRoot, resolve(projectRoot, distDir));
  if (!relativePath || relativePath === ".." || relativePath.startsWith(`..${sep}`)) {
    throw new TypeError(`Next.js build location must be inside the project: ${distDir}`);
  }

  return distDir;
}

function writeJsonAtomically(file, value) {
  mkdirSync(runtimeDirectory, { recursive: true });
  const temporaryFile = `${file}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporaryFile, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(temporaryFile, file);
}

export function writeCurrentBuild(distDir) {
  writeJsonAtomically(currentBuildFile, { distDir });
}

export function writeActiveServers(servers) {
  writeJsonAtomically(activeServersFile, servers);
}
