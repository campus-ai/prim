import { createHash, randomBytes } from "node:crypto";
import {
  constants,
  accessSync,
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { atomicWriteFile, syncDirectory, syncFile } from "./atomic-file.js";
import { STABLE_HOOK_LAUNCHER_NAME, packageRoot, packageVersion } from "./bin-path.js";
import { withFileLockSync } from "./file-lock.js";
import { GIT_HOOK_ENTRYPOINT_CONTENT, GIT_HOOK_ENTRYPOINT_NAME } from "./git-hook-contract.js";
import { KEYRING_LOADER, KEYRING_NATIVE_FILES, keyringNativeBinary } from "./native-keyring.js";
import { type PrimConfigDirectoryOptions, primConfigDirectory } from "./paths.js";
import { compareSemver } from "./semver.js";

const HOOK_RUNTIME_SCHEMA_VERSION = 1;
const DIRECTORY_MODE = 0o700;
const DATA_FILE_MODE = 0o600;
const LAUNCHER_MODE = 0o700;
const RELEASE_PREFIX = "release-";
const RELEASE_NAME_RE = /^release-[0-9a-f]{64}$/u;
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_RELEASES = 8;
const MAX_RELEASE_DELETIONS_PER_STAGE = 8;
const RETAIN_PREDECESSORS = 2;
const RELEASE_GRACE_MS = 10 * 60 * 1000;

export const HOOK_RUNTIME_ENTRIES = {
  // SessionStart self-healing resolves this exact CLI entry to run
  // `daemon ensure`; it must travel with the immutable hook release.
  prim: "dist/index.js",
  "prim-hook": "dist/hooks/prim-hook.js",
  "prim-pre-commit": "dist/hooks/pre-commit.js",
  "prim-post-commit": "dist/hooks/post-commit.js",
  "prim-post-rewrite": "dist/hooks/post-rewrite.js",
  "prim-pre-tool-use-worker": "dist/hooks/pre-tool-use-worker.js",
  "prim-pre-tool-use": "dist/hooks/pre-tool-use.js",
  "prim-post-tool-use": "dist/hooks/post-tool-use.js",
  "prim-session-start": "dist/hooks/session-start.js",
  "prim-session-end": "dist/hooks/session-end.js",
  "prim-daemon-server": "dist/daemon/server.js",
  "prim-statusline": "dist/statusline-main.js",
} as const;

type HookRuntimeBin = keyof typeof HOOK_RUNTIME_ENTRIES;

const SOURCE_ENTRIES: Record<HookRuntimeBin, string> = Object.fromEntries(
  Object.entries(HOOK_RUNTIME_ENTRIES).map(([bin, target]) => [
    bin,
    target.replace(/^dist\//u, ""),
  ]),
) as Record<HookRuntimeBin, string>;

type HookRuntimeManifest = {
  schemaVersion: typeof HOOK_RUNTIME_SCHEMA_VERSION;
  version: string;
  nodePath: string;
  files: Record<HookRuntimeBin, string>;
  native?: Record<string, string>;
};

export type HookRuntimePaths = {
  configDir: string;
  launcher: string;
  /** Frozen Git hook entrypoint that managed hook blocks exec. */
  gitHookEntrypoint: string;
  runtimeDir: string;
  releasesDir: string;
  current: string;
  selectionLock: string;
};

export type StageHookRuntimeOptions = PrimConfigDirectoryOptions & {
  sourceDir?: string;
  nodePath?: string;
  version?: string;
};

export type StageHookRuntimeResult = {
  changed: boolean;
  releaseDir: string;
  manifest: HookRuntimeManifest;
  paths: HookRuntimePaths;
};

export type RemoveHookRuntimeResult = {
  changed: boolean;
  paths: HookRuntimePaths;
};

export type HookRuntimeInspection =
  | Readonly<{ state: "ready"; version: string }>
  | Readonly<{ state: "missing" | "invalid" }>;

export function hookRuntimePaths(options: PrimConfigDirectoryOptions = {}): HookRuntimePaths {
  // The persisted POSIX launcher can only resolve its default from HOME. Pass
  // that exact environment value into the shared canonical path resolver so
  // staging cannot silently fall back to a different OS-account directory.
  const env = options.env ?? process.env;
  const configDir = primConfigDirectory({
    ...options,
    env,
    homeDir: options.homeDir ?? env.HOME ?? "",
  });
  const runtimeDir = join(configDir, "hook-runtime");
  return {
    configDir,
    launcher: join(configDir, STABLE_HOOK_LAUNCHER_NAME),
    gitHookEntrypoint: join(configDir, GIT_HOOK_ENTRYPOINT_NAME),
    runtimeDir,
    releasesDir: join(runtimeDir, "releases"),
    current: join(runtimeDir, "current"),
    selectionLock: join(runtimeDir, "selection.lock"),
  };
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function exactManifest(manifest: HookRuntimeManifest): string {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

function exactKeys(value: object, expected: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  return actual.length === wanted.length && actual.every((key, index) => key === wanted[index]);
}

function releaseId(manifest: HookRuntimeManifest): string {
  return createHash("sha256").update(exactManifest(manifest)).digest("hex");
}

function runtimePackageJson(manifest: HookRuntimeManifest): string {
  return `${JSON.stringify(
    {
      name: "@primitive.ai/prim",
      version: manifest.version,
      type: "module",
      bin: HOOK_RUNTIME_ENTRIES,
    },
    null,
    2,
  )}\n`;
}

function validateRelease(releaseDir: string, manifest: HookRuntimeManifest): boolean {
  try {
    if (!directReleaseLayout(releaseDir, manifest)) return false;
    if (readFileSync(join(releaseDir, "manifest.json"), "utf8") !== exactManifest(manifest)) {
      return false;
    }
    if (readFileSync(join(releaseDir, "package.json"), "utf8") !== runtimePackageJson(manifest)) {
      return false;
    }
    if (readFileSync(join(releaseDir, "node"), "utf8") !== `${manifest.nodePath}\n`) {
      return false;
    }
    for (const [bin, relativePath] of Object.entries(HOOK_RUNTIME_ENTRIES) as [
      HookRuntimeBin,
      string,
    ][]) {
      const target = join(releaseDir, relativePath);
      if (sha256(target) !== manifest.files[bin]) return false;
    }
    for (const [path, digest] of Object.entries(manifest.native ?? {})) {
      if (sha256(join(releaseDir, path)) !== digest) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function directReleaseLayout(releaseDir: string, manifest: HookRuntimeManifest): boolean {
  try {
    const directories = new Set([releaseDir]);
    for (const relativePath of [
      ...Object.values(HOOK_RUNTIME_ENTRIES),
      ...Object.keys(manifest.native ?? {}),
    ]) {
      for (
        let directory = dirname(relativePath);
        directory !== ".";
        directory = dirname(directory)
      ) {
        directories.add(join(releaseDir, directory));
      }
    }
    if (![...directories].every((directory) => lstatSync(directory).isDirectory())) return false;
    const files = [
      "manifest.json",
      "package.json",
      "node",
      ...Object.values(HOOK_RUNTIME_ENTRIES),
      ...Object.keys(manifest.native ?? {}),
    ];
    const owned = new Set([...directories, ...files.map((path) => join(releaseDir, path))]);
    if (
      ![...directories].every((directory) =>
        readdirSync(directory).every((name) => owned.has(join(directory, name))),
      )
    )
      return false;
    return files.every((relativePath) => lstatSync(join(releaseDir, relativePath)).isFile());
  } catch {
    return false;
  }
}

function readReleaseManifest(releaseDir: string, releaseName: string): HookRuntimeManifest | null {
  try {
    const manifestPath = join(releaseDir, "manifest.json");
    const manifestStat = statSync(manifestPath);
    if (!manifestStat.isFile() || manifestStat.size > MAX_MANIFEST_BYTES) return null;
    const raw = readFileSync(manifestPath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    if (
      !exactKeys(parsed, [
        "schemaVersion",
        "version",
        "nodePath",
        "files",
        ...("native" in parsed ? ["native"] : []),
      ])
    )
      return null;
    const candidate = parsed as Partial<HookRuntimeManifest>;
    if (
      candidate.schemaVersion !== HOOK_RUNTIME_SCHEMA_VERSION ||
      typeof candidate.version !== "string" ||
      compareSemver(candidate.version, candidate.version) !== 0 ||
      typeof candidate.nodePath !== "string" ||
      !isAbsolute(candidate.nodePath) ||
      /[\r\n]/u.test(candidate.nodePath) ||
      !candidate.files ||
      typeof candidate.files !== "object" ||
      Array.isArray(candidate.files) ||
      !exactKeys(candidate.files, Object.keys(HOOK_RUNTIME_ENTRIES)) ||
      Object.values(candidate.files).some(
        (digest) => typeof digest !== "string" || !/^[0-9a-f]{64}$/u.test(digest),
      )
    ) {
      return null;
    }
    if (
      candidate.native !== undefined &&
      (!candidate.native ||
        typeof candidate.native !== "object" ||
        Array.isArray(candidate.native) ||
        !exactKeys(candidate.native, KEYRING_NATIVE_FILES) ||
        Object.values(candidate.native).some(
          (digest) => typeof digest !== "string" || !/^[a-f0-9]{64}$/u.test(digest),
        ))
    )
      return null;
    const manifest = candidate as HookRuntimeManifest;
    if (
      raw !== exactManifest(manifest) ||
      releaseName !== `${RELEASE_PREFIX}${releaseId(manifest)}` ||
      !validateRelease(releaseDir, manifest)
    ) {
      return null;
    }
    return manifest;
  } catch {
    return null;
  }
}

type SelectedRelease = {
  name: string;
  dir: string;
  manifest: HookRuntimeManifest;
};

function readSelectedRelease(paths: HookRuntimePaths): SelectedRelease | null {
  let raw: string;
  try {
    raw = readFileSync(paths.current, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const name = raw.endsWith("\n") ? raw.slice(0, -1) : "";
  if (`${name}\n` !== raw || !RELEASE_NAME_RE.test(name)) {
    throw new Error("cannot stage hook runtime: selected release is malformed");
  }
  const dir = join(paths.releasesDir, name);
  const manifest = readReleaseManifest(dir, name);
  if (!manifest) {
    throw new Error("cannot stage hook runtime: immutable release is corrupt");
  }
  return { name, dir, manifest };
}

/**
 * The keyring loader of the selected hook runtime release, for prim code that
 * has none of its own: the launchd daemon is staged as a single file.
 */
export function selectedHookRuntimeKeyringLoader(
  options: PrimConfigDirectoryOptions = {},
): string | undefined {
  try {
    const selected = readSelectedRelease(hookRuntimePaths(options));
    if (!selected?.manifest.native) return undefined;
    const loader = join(selected.dir, "native", "keyring.cjs");
    return existsSync(loader) ? loader : undefined;
  } catch {
    return undefined;
  }
}

type ReleaseEntry = { name: string; dir: string; mtimeMs: number };

function releaseEntries(paths: HookRuntimePaths): ReleaseEntry[] {
  return readdirSync(paths.releasesDir, { withFileTypes: true }).flatMap((entry) => {
    if (!entry.isDirectory() || !RELEASE_NAME_RE.test(entry.name)) return [];
    const dir = join(paths.releasesDir, entry.name);
    try {
      return [{ name: entry.name, dir, mtimeMs: statSync(dir).mtimeMs }];
    } catch {
      return [];
    }
  });
}

function pruneReleases(
  paths: HookRuntimePaths,
  protectedNames: ReadonlySet<string>,
  reserveSlots: number,
  now: number,
): void {
  // The launcher snapshots `current` without taking the installer lock. Keep
  // the selected release, its immediate predecessors, and every recent
  // release so an already-running hook can finish. Admission fails instead of
  // deleting protected bytes when the owner-only store reaches its hard cap.
  const entries = releaseEntries(paths).sort(
    (left, right) => right.mtimeMs - left.mtimeMs || left.name.localeCompare(right.name),
  );
  const protectedWithPredecessors = new Set(protectedNames);
  for (const entry of entries) {
    if (protectedWithPredecessors.size >= protectedNames.size + RETAIN_PREDECESSORS) break;
    if (!protectedWithPredecessors.has(entry.name)) protectedWithPredecessors.add(entry.name);
  }
  const candidates = entries
    .filter(
      (entry) =>
        !protectedWithPredecessors.has(entry.name) && now - entry.mtimeMs >= RELEASE_GRACE_MS,
    )
    .sort((left, right) => left.mtimeMs - right.mtimeMs || left.name.localeCompare(right.name));
  let remaining = entries.length;
  let deleted = 0;
  for (const entry of candidates) {
    if (remaining + reserveSlots <= MAX_RELEASES || deleted >= MAX_RELEASE_DELETIONS_PER_STAGE) {
      break;
    }
    rmSync(entry.dir, { recursive: true, force: true });
    remaining -= 1;
    deleted += 1;
  }
  if (remaining + reserveSlots > MAX_RELEASES) {
    throw new Error(
      "cannot stage hook runtime: release retention is full while recent runtimes are protected",
    );
  }
}

function sourceManifest(sourceDir: string, version: string, nodePath: string): HookRuntimeManifest {
  const files = {} as Record<HookRuntimeBin, string>;
  for (const [bin, relativePath] of Object.entries(SOURCE_ENTRIES) as [HookRuntimeBin, string][]) {
    const source = join(sourceDir, relativePath);
    if (!existsSync(source) || !statSync(source).isFile()) {
      throw new Error(`cannot stage hook runtime: missing self-contained ${bin} bundle`);
    }
    files[bin] = sha256(source);
  }
  return {
    schemaVersion: HOOK_RUNTIME_SCHEMA_VERSION,
    version,
    nodePath,
    files,
    native: {
      "native/keyring.cjs": createHash("sha256").update(KEYRING_LOADER).digest("hex"),
      "native/keyring.node": sha256(keyringNativeBinary()),
    },
  };
}

/**
 * Static launcher bytes. It uses shell builtins only, snapshots one immutable
 * release name from the atomic selector, validates the closed bin vocabulary,
 * and execs the exact Node path recorded with that release.
 */
export const STABLE_HOOK_LAUNCHER_CONTENT = `#!/bin/sh
set -eu
case "$0" in */*) prim_launcher_dir=\${0%/*} ;; *) exit 78 ;; esac
IFS= read -r prim_release_name < "$prim_launcher_dir/hook-runtime/current" || exit 69
case "$prim_release_name" in ${RELEASE_PREFIX}*) ;; *) exit 69 ;; esac
prim_release_id=\${prim_release_name#${RELEASE_PREFIX}}
case "$prim_release_id" in *[!0-9a-f]*|"") exit 69 ;; esac
[ "\${#prim_release_id}" -eq 64 ] || exit 69
prim_release="$prim_launcher_dir/hook-runtime/releases/$prim_release_name"
case "\${1-}" in
${Object.entries(HOOK_RUNTIME_ENTRIES)
  .map(([bin, entry]) => `  ${bin}) prim_entry="$prim_release/${entry}" ;;`)
  .join("\n")}
  *) exit 64 ;;
esac
shift
IFS= read -r prim_node < "$prim_release/node" || exit 69
case "$prim_node" in /*) ;; *) exit 69 ;; esac
[ -x "$prim_node" ] && [ -f "$prim_entry" ] || exit 69
exec "$prim_node" "$prim_entry" "$@"
`;

function privateDirectory(path: string): boolean {
  const stat = lstatIfPresent(path);
  if (!stat?.isDirectory()) return false;
  if (process.platform === "win32") return true;
  const uid = process.getuid?.();
  return (Number(stat.mode) & 0o777) === DIRECTORY_MODE && (uid === undefined || stat.uid === uid);
}

function privateFile(path: string, mode: number): boolean {
  const stat = lstatIfPresent(path);
  if (!stat?.isFile()) return false;
  if (process.platform === "win32") return true;
  const uid = process.getuid?.();
  return (Number(stat.mode) & 0o777) === mode && (uid === undefined || stat.uid === uid);
}

function hasSafeRuntimeLayout(paths: HookRuntimePaths, selected: SelectedRelease): boolean {
  const releaseDirectories = new Set([selected.dir]);
  for (const relativePath of [
    ...Object.values(HOOK_RUNTIME_ENTRIES),
    ...Object.keys(selected.manifest.native ?? {}),
  ]) {
    for (let directory = dirname(relativePath); directory !== "."; directory = dirname(directory)) {
      releaseDirectories.add(join(selected.dir, directory));
    }
  }
  if (
    !privateDirectory(paths.configDir) ||
    !privateDirectory(paths.runtimeDir) ||
    !privateDirectory(paths.releasesDir) ||
    ![...releaseDirectories].every(privateDirectory) ||
    !privateFile(paths.launcher, LAUNCHER_MODE) ||
    !privateFile(paths.current, DATA_FILE_MODE) ||
    !privateFile(join(selected.dir, "manifest.json"), DATA_FILE_MODE) ||
    !privateFile(join(selected.dir, "package.json"), DATA_FILE_MODE) ||
    !privateFile(join(selected.dir, "node"), DATA_FILE_MODE)
  ) {
    return false;
  }
  return [
    ...Object.values(HOOK_RUNTIME_ENTRIES),
    ...Object.keys(selected.manifest.native ?? {}),
  ].every((relativePath) => privateFile(join(selected.dir, relativePath), DATA_FILE_MODE));
}

function sameNodeExecutable(recorded: string, desired: string): boolean {
  try {
    if (!statSync(recorded).isFile()) return false;
    accessSync(recorded, constants.X_OK);
    // The immutable launcher will execute this path later. A diagnostic must
    // not execute manifest-controlled bytes to find out whether that is safe;
    // compare executable identities without running the recorded path.
    return realpathSync(recorded) === realpathSync(desired);
  } catch {
    return false;
  }
}

function recordedNodeMatchesCurrentProcess(nodePath: string): boolean {
  return sameNodeExecutable(nodePath, process.execPath);
}

/** Inspect the selected immutable hook runtime without staging or repairing it. */
export function inspectHookRuntime(
  options: PrimConfigDirectoryOptions = {},
): HookRuntimeInspection {
  let paths: HookRuntimePaths;
  try {
    paths = hookRuntimePaths(options);
  } catch {
    return { state: "invalid" };
  }

  const launcher = lstatIfPresent(paths.launcher);
  const selector = lstatIfPresent(paths.current);
  if (!(launcher || selector)) return { state: "missing" };
  if (!(launcher && selector)) return { state: "invalid" };

  try {
    if (readFileSync(paths.launcher, "utf8") !== STABLE_HOOK_LAUNCHER_CONTENT) {
      return { state: "invalid" };
    }
    const selected = readSelectedRelease(paths);
    if (!selected) return { state: "invalid" };
    assertOwnedHookRuntime(paths);
    if (!hasSafeRuntimeLayout(paths, selected)) return { state: "invalid" };
    return recordedNodeMatchesCurrentProcess(selected.manifest.nodePath)
      ? { state: "ready", version: selected.manifest.version }
      : { state: "invalid" };
  } catch {
    return { state: "invalid" };
  }
}

function writeRelease(
  sourceDir: string,
  releaseDir: string,
  manifest: HookRuntimeManifest,
  releasesDir: string,
): void {
  const stagingDir = mkdtempSync(join(releasesDir, ".stage-"));
  chmodSync(stagingDir, DIRECTORY_MODE);
  try {
    const directories = new Set<string>([stagingDir]);
    const syncStagedFile = (path: string) => {
      syncFile(path);
      for (let directory = dirname(path); ; directory = dirname(directory)) {
        directories.add(directory);
        if (directory === stagingDir) break;
      }
    };
    for (const [bin, targetRelative] of Object.entries(HOOK_RUNTIME_ENTRIES) as [
      HookRuntimeBin,
      string,
    ][]) {
      const source = join(sourceDir, SOURCE_ENTRIES[bin]);
      const target = join(stagingDir, targetRelative);
      mkdirSync(dirname(target), { recursive: true, mode: DIRECTORY_MODE });
      chmodSync(dirname(target), DIRECTORY_MODE);
      copyFileSync(source, target);
      chmodSync(target, DATA_FILE_MODE);
      if (sha256(target) !== manifest.files[bin]) {
        throw new Error(`cannot stage hook runtime: ${bin} changed while it was copied`);
      }
      syncStagedFile(target);
    }
    if (manifest.native) {
      const nativeDir = join(stagingDir, "native");
      mkdirSync(nativeDir, { mode: DIRECTORY_MODE });
      writeFileSync(join(nativeDir, "keyring.cjs"), KEYRING_LOADER, { mode: DATA_FILE_MODE });
      copyFileSync(keyringNativeBinary(), join(nativeDir, "keyring.node"));
      chmodSync(join(nativeDir, "keyring.node"), DATA_FILE_MODE);
      for (const [path, digest] of Object.entries(manifest.native)) {
        const target = join(stagingDir, path);
        if (sha256(target) !== digest)
          throw new Error("Native credential store changed while copying");
        syncStagedFile(target);
      }
    }
    const nodePath = join(stagingDir, "node");
    writeFileSync(nodePath, `${manifest.nodePath}\n`, {
      encoding: "utf8",
      flag: "wx",
      mode: DATA_FILE_MODE,
    });
    syncStagedFile(nodePath);
    const packageJsonPath = join(stagingDir, "package.json");
    writeFileSync(packageJsonPath, runtimePackageJson(manifest), {
      encoding: "utf8",
      flag: "wx",
      mode: DATA_FILE_MODE,
    });
    syncStagedFile(packageJsonPath);
    const manifestPath = join(stagingDir, "manifest.json");
    writeFileSync(manifestPath, exactManifest(manifest), {
      encoding: "utf8",
      flag: "wx",
      mode: DATA_FILE_MODE,
    });
    syncStagedFile(manifestPath);
    for (const directory of [...directories].sort((left, right) => right.length - left.length)) {
      syncDirectory(directory);
    }
    try {
      renameSync(stagingDir, releaseDir);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if ((code !== "EEXIST" && code !== "ENOTEMPTY") || !validateRelease(releaseDir, manifest)) {
        throw error;
      }
    }
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }
}

/**
 * The first PATH `node` that resolves to the running Node. `process.execPath`
 * is a versioned real path (e.g. Homebrew's Cellar) that an upgrade deletes,
 * leaving every hook exiting 69; a package manager's alias follows upgrades.
 */
export function stableNodePath(
  execPath: string = process.execPath,
  searchPath: string = process.env.PATH ?? "",
): string {
  let target: string;
  try {
    target = realpathSync(execPath);
  } catch {
    return execPath;
  }
  for (const directory of searchPath.split(delimiter)) {
    if (!isAbsolute(directory)) continue;
    const candidate = join(directory, "node");
    try {
      if (realpathSync(candidate) === target) return candidate;
    } catch {
      // No node in this PATH entry.
    }
  }
  return execPath;
}

/** Prepare and atomically select a durable, self-contained exact hook runtime. */
export function stageHookRuntime(options: StageHookRuntimeOptions = {}): StageHookRuntimeResult {
  const root = packageRoot();
  const sourceDir = options.sourceDir ?? (root ? join(root, "dist", "hook-runtime") : null);
  const version = options.version ?? packageVersion();
  const nodePath = resolve(options.nodePath ?? stableNodePath());
  if (
    !sourceDir ||
    !version ||
    compareSemver(version, version) !== 0 ||
    !isAbsolute(nodePath) ||
    /[\r\n]/u.test(nodePath)
  ) {
    throw new Error("cannot stage hook runtime: package identity is unavailable");
  }

  const manifest = sourceManifest(sourceDir, version, nodePath);
  const paths = hookRuntimePaths(options);
  const releaseName = `${RELEASE_PREFIX}${releaseId(manifest)}`;
  const releaseDir = join(paths.releasesDir, releaseName);
  mkdirSync(paths.releasesDir, { recursive: true, mode: DIRECTORY_MODE });
  chmodSync(paths.configDir, DIRECTORY_MODE);
  chmodSync(paths.runtimeDir, DIRECTORY_MODE);
  chmodSync(paths.releasesDir, DIRECTORY_MODE);

  return withFileLockSync(paths.selectionLock, () => {
    const now = Date.now();
    const selected = readSelectedRelease(paths);
    if (selected) utimesSync(selected.dir, now / 1000, now / 1000);
    const precedence = selected ? compareSemver(selected.manifest.version, manifest.version) : -1;
    if (precedence === undefined) {
      throw new Error("cannot stage hook runtime: selected release version is malformed");
    }
    const selectRequested =
      !selected ||
      precedence < 0 ||
      (precedence === 0 && !sameNodeExecutable(selected.manifest.nodePath, nodePath));
    const requestedExists = existsSync(releaseDir);
    const protectedBefore = new Set<string>(selected ? [selected.name] : []);
    if (selectRequested && requestedExists) protectedBefore.add(releaseName);
    pruneReleases(paths, protectedBefore, selectRequested && !requestedExists ? 1 : 0, now);

    if (selectRequested && !validateRelease(releaseDir, manifest)) {
      if (requestedExists) {
        throw new Error("cannot stage hook runtime: immutable release is corrupt");
      }
      writeRelease(sourceDir, releaseDir, manifest, paths.releasesDir);
    }

    const finalRelease = selectRequested
      ? { name: releaseName, dir: releaseDir, manifest }
      : (selected as SelectedRelease);
    const launcherCurrent = (() => {
      try {
        return readFileSync(paths.launcher, "utf8") === STABLE_HOOK_LAUNCHER_CONTENT;
      } catch {
        return false;
      }
    })();
    const selectorCurrent = selected?.name === finalRelease.name;
    if (!launcherCurrent) {
      atomicWriteFile(paths.launcher, STABLE_HOOK_LAUNCHER_CONTENT, {
        ensureParent: true,
        mode: LAUNCHER_MODE,
      });
    }
    // Frozen bytes, so an older stager rewriting it cannot downgrade anything.
    const entrypointCurrent = gitHookEntrypointCurrent(paths);
    if (!entrypointCurrent) {
      atomicWriteFile(paths.gitHookEntrypoint, GIT_HOOK_ENTRYPOINT_CONTENT, {
        ensureParent: true,
        mode: LAUNCHER_MODE,
      });
    }
    if (!selectorCurrent) {
      // The selector is authority-bearing: make the entire immutable release
      // durable before a crash can expose its name to the stable launcher.
      syncDirectory(paths.releasesDir);
      atomicWriteFile(paths.current, `${finalRelease.name}\n`, {
        ensureParent: true,
        mode: DATA_FILE_MODE,
      });
    }
    utimesSync(finalRelease.dir, now / 1000, now / 1000);
    pruneReleases(
      paths,
      new Set([finalRelease.name, ...(selected ? [selected.name] : [])]),
      0,
      now,
    );

    return {
      changed: !launcherCurrent || !entrypointCurrent || !selectorCurrent,
      releaseDir: finalRelease.dir,
      manifest: finalRelease.manifest,
      paths,
    };
  });
}

function gitHookEntrypointCurrent(paths: HookRuntimePaths): boolean {
  try {
    return readFileSync(paths.gitHookEntrypoint, "utf8") === GIT_HOOK_ENTRYPOINT_CONTENT;
  } catch {
    return false;
  }
}

export type GitHookEntrypointState = "ready" | "missing" | "invalid";

/**
 * Whether a managed Git hook block on this machine reaches prim: the frozen
 * entrypoint, the frozen launcher it execs, and a selected release. Read-only
 * and cheap enough for hook inspection; doctor's hook-runtime check validates
 * the selected release itself.
 */
export function inspectGitHookEntrypoint(
  options: PrimConfigDirectoryOptions = {},
): GitHookEntrypointState {
  let paths: HookRuntimePaths;
  try {
    paths = hookRuntimePaths(options);
  } catch {
    return "invalid";
  }
  try {
    const entrypoint = lstatIfPresent(paths.gitHookEntrypoint);
    if (!entrypoint) return "missing";
    if (
      !entrypoint.isFile() ||
      (Number(entrypoint.mode) & 0o100) === 0 ||
      !gitHookEntrypointCurrent(paths) ||
      readFileSync(paths.launcher, "utf8") !== STABLE_HOOK_LAUNCHER_CONTENT ||
      !lstatIfPresent(paths.current)?.isFile()
    ) {
      return "invalid";
    }
    return "ready";
  } catch {
    return "invalid";
  }
}

function lstatIfPresent(path: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
}

export function assertOwnedHookRuntime(paths: HookRuntimePaths): void {
  const entrypoint = lstatIfPresent(paths.gitHookEntrypoint);
  if (entrypoint && (!entrypoint.isFile() || !gitHookEntrypointCurrent(paths))) {
    throw new Error(
      `refusing to remove unrecognized Git hook entrypoint at ${paths.gitHookEntrypoint}`,
    );
  }
  const launcher = lstatIfPresent(paths.launcher);
  if (launcher) {
    if (
      !launcher.isFile() ||
      readFileSync(paths.launcher, "utf8") !== STABLE_HOOK_LAUNCHER_CONTENT
    ) {
      throw new Error(`refusing to remove unrecognized hook launcher at ${paths.launcher}`);
    }
  }
  const runtime = lstatIfPresent(paths.runtimeDir);
  if (!runtime) return;
  if (!runtime.isDirectory()) {
    throw new Error(`refusing to remove non-directory hook runtime at ${paths.runtimeDir}`);
  }

  const allowed = new Set(["current", "releases", "selection.lock"]);
  const unexpected = readdirSync(paths.runtimeDir).filter((entry) => !allowed.has(entry));
  if (unexpected.length > 0) {
    throw new Error(
      `refusing to remove hook runtime with unrecognized entries: ${unexpected.sort().join(", ")}`,
    );
  }

  const current = lstatIfPresent(paths.current);
  const releases = lstatIfPresent(paths.releasesDir);
  if (current) {
    if (!current.isFile() || !releases || !readSelectedRelease(paths)) {
      throw new Error(`refusing to remove malformed hook runtime selection at ${paths.current}`);
    }
  }
  if (!releases) return;
  if (!releases.isDirectory()) {
    throw new Error(`refusing to remove non-directory hook releases at ${paths.releasesDir}`);
  }
  for (const entry of readdirSync(paths.releasesDir, { withFileTypes: true })) {
    const releaseDir = join(paths.releasesDir, entry.name);
    if (
      !entry.isDirectory() ||
      !RELEASE_NAME_RE.test(entry.name) ||
      !readReleaseManifest(releaseDir, entry.name)
    ) {
      throw new Error(`refusing to remove unrecognized hook release ${releaseDir}`);
    }
  }
}

/**
 * Remove only a fully recognized immutable hook runtime.
 *
 * The selection lock serializes this contraction against a concurrent stage.
 * Unknown launchers, releases, or co-located files abort before deletion.
 */
export function removeHookRuntime(
  options: PrimConfigDirectoryOptions = {},
): RemoveHookRuntimeResult {
  const paths = hookRuntimePaths(options);
  const hadLauncher = lstatIfPresent(paths.launcher) !== undefined;
  const hadEntrypoint = lstatIfPresent(paths.gitHookEntrypoint) !== undefined;
  const hadRuntime = lstatIfPresent(paths.runtimeDir) !== undefined;
  if (!hadLauncher && !hadEntrypoint && !hadRuntime) return { changed: false, paths };

  // Reject obvious foreign ownership before taking a lock inside the runtime.
  assertOwnedHookRuntime(paths);
  if (!hadRuntime) {
    rmSync(paths.gitHookEntrypoint, { force: true });
    rmSync(paths.launcher, { force: true });
    return { changed: true, paths };
  }

  withFileLockSync(paths.selectionLock, () => {
    assertOwnedHookRuntime(paths);
    // The entrypoint goes first: every managed Git hook block becomes a no-op.
    if (lstatIfPresent(paths.gitHookEntrypoint)) rmSync(paths.gitHookEntrypoint, { force: true });
    if (lstatIfPresent(paths.launcher)) rmSync(paths.launcher, { force: true });
    const quarantined = `${paths.runtimeDir}.uninstall-${String(process.pid)}-${randomBytes(8).toString("hex")}`;
    renameSync(paths.runtimeDir, quarantined);
    rmSync(quarantined, { recursive: true, force: true });
  });
  return { changed: true, paths };
}
