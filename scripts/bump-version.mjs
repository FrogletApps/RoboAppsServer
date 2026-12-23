import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * Returns the Git commit count for `cwd` (`git rev-list --count HEAD`),
 * or `null` when Git is unavailable or `cwd` is not a Git repository.
 */
export function getGitCommitCount(cwd) {
  try {
    const output = execFileSync("git", ["rev-list", "--count", "HEAD"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (/^[1-9]\d*$/.test(output)) {
      return Number.parseInt(output, 10);
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Computes the next unpadded CalVer+build version (e.g., "2026.12.23+82", "2027.1.5+90").
 * - When `options.buildNumber` is a positive integer (e.g. Git commit count), returns `YYYY.M.D+<buildNumber>`.
 * - Otherwise (e.g. Git unavailable in Docker), increments the existing `+N` build number
 *   monotonically across dates, or defaults to `YYYY.M.D+1` if `currentVersion` is not CalVer+build.
 */
export function computeNextVersion(currentVersion, now = new Date(), options = {}) {
  const datePart = `${now.getFullYear()}.${now.getMonth() + 1}.${now.getDate()}`;
  const providedBuildNumber = options?.buildNumber;
  if (
    typeof providedBuildNumber === "number" &&
    Number.isInteger(providedBuildNumber) &&
    providedBuildNumber >= 1
  ) {
    return `${datePart}+${providedBuildNumber}`;
  }

  const cleanCurrent = typeof currentVersion === "string" ? currentVersion.trim().replace(/^v/i, "") : "";
  const match = cleanCurrent.match(/^\d{4}\.(?:[1-9]|1[0-2])\.(?:[1-9]|[12]\d|3[01])\+([1-9]\d*)$/);

  if (match) {
    const nextBuild = Number.parseInt(match[1], 10) + 1;
    return `${datePart}+${nextBuild}`;
  }

  return `${datePart}+1`;
}

function detectEol(text) {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

function writeJsonPreservingEol(filePath, data, originalText) {
  const eol = detectEol(originalText);
  const trailingNewline = originalText.endsWith("\n") ? eol : "";
  const formatted = JSON.stringify(data, null, 2).replace(/\n/g, eol) + trailingNewline;
  writeFileSync(filePath, formatted, "utf8");
}

export function bumpVersionFiles(rootDir, now = new Date(), options = {}) {
  const pkgPath = path.join(rootDir, "package.json");
  const pkgRaw = readFileSync(pkgPath, "utf8");
  const pkg = JSON.parse(pkgRaw);

  const previousVersion = pkg.version;
  const buildNumber =
    options?.buildNumber !== undefined ? options.buildNumber : getGitCommitCount(rootDir);
  const nextVersion = computeNextVersion(previousVersion, now, { buildNumber });
  const serverVersion = `v${nextVersion}`;

  pkg.version = nextVersion;
  writeJsonPreservingEol(pkgPath, pkg, pkgRaw);

  const lockPath = path.join(rootDir, "package-lock.json");
  if (existsSync(lockPath)) {
    const lockRaw = readFileSync(lockPath, "utf8");
    const lock = JSON.parse(lockRaw);
    lock.version = nextVersion;
    if (lock.packages && lock.packages[""]) {
      lock.packages[""].version = nextVersion;
    }
    writeJsonPreservingEol(lockPath, lock, lockRaw);
  }

  const versionTsPath = path.join(rootDir, "src", "core", "version.ts");
  const versionTsRaw = readFileSync(versionTsPath, "utf8");
  const updatedVersionTs = versionTsRaw.replace(
    /export const SERVER_VERSION = "[^"]+";/,
    `export const SERVER_VERSION = "${serverVersion}";`
  );
  if (updatedVersionTs === versionTsRaw && !versionTsRaw.includes(`SERVER_VERSION = "${serverVersion}"`)) {
    throw new Error(`Could not locate SERVER_VERSION declaration in ${versionTsPath}`);
  }
  writeFileSync(versionTsPath, updatedVersionTs, "utf8");

  return { previousVersion, nextVersion, serverVersion };
}

export function isVersionBumpSkipped(env = process.env) {
  const raw = env?.SKIP_VERSION_BUMP;
  if (typeof raw !== "string") return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

export function runBumpCli({
  argv = process.argv.slice(2),
  env = process.env,
  defaultRootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
  now = new Date(),
  buildNumber,
  log = console.log,
} = {}) {
  const force = argv.includes("--force");
  let rootDir = defaultRootDir;

  const rootIdx = argv.indexOf("--root");
  if (rootIdx !== -1) {
    const providedRoot = argv[rootIdx + 1];
    if (!providedRoot) {
      throw new Error("Missing path after --root");
    }
    rootDir = path.resolve(providedRoot);
  }

  if (!force && isVersionBumpSkipped(env)) {
    log(`Skipping version bump (SKIP_VERSION_BUMP=${env.SKIP_VERSION_BUMP})`);
    return { skipped: true };
  }

  const bumpOptions = buildNumber !== undefined ? { buildNumber } : {};
  const { previousVersion, nextVersion, serverVersion } = bumpVersionFiles(rootDir, now, bumpOptions);
  log(`Bumped version: ${previousVersion} -> ${nextVersion} (${serverVersion})`);
  return { skipped: false, previousVersion, nextVersion, serverVersion };
}

const isDirectExecution =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectExecution) {
  runBumpCli();
}
