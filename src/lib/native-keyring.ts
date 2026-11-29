import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
export const KEYRING_LOADER = 'module.exports = require("./keyring.node");\n';
export const KEYRING_NATIVE_FILES = ["native/keyring.cjs", "native/keyring.node"] as const;

const MISSING =
  "Cannot stage the native credential store; reinstall Prim with optional dependencies enabled.";

/**
 * The data folder holding the launchd daemon's own keyring loader and binary,
 * beside runtime/. Not named native/: earlier daemons search for
 * native/keyring.cjs and never stage or check this copy, so they must not load it.
 */
export const DAEMON_KEYRING_DIR = "daemon-keyring";

const STAGED_DAEMON_RELEASE_RE = /^release-[0-9a-f]{16}$/u;

/**
 * A copied runtime's own native/ file, searched upward from `start`. The search
 * stops at the package (or copied runtime) root, the first folder with a
 * package.json, so a native/ folder in a project or prefix around the install
 * is never used.
 */
function ownNativeFile(start: string, name: string): string | undefined {
  let directory = start;
  for (let depth = 0; depth < 5; depth++) {
    const file = join(directory, "native", name);
    if (existsSync(file)) return file;
    if (existsSync(join(directory, "package.json"))) return undefined;
    const parent = dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
  return undefined;
}

/**
 * The keyring loader the code in `start` should require, or undefined to load
 * @napi-rs/keyring by name. The launchd daemon, staged alone in
 * <data>/prim/runtime/releases/<release>, uses only <data>/prim/daemon-keyring.
 */
export function keyringLoaderPath(start: string): string | undefined {
  const releases = dirname(start);
  const runtime = dirname(releases);
  if (
    STAGED_DAEMON_RELEASE_RE.test(basename(start)) &&
    basename(releases) === "releases" &&
    basename(runtime) === "runtime"
  ) {
    const loader = join(dirname(runtime), DAEMON_KEYRING_DIR, "keyring.cjs");
    return existsSync(loader) ? loader : undefined;
  }
  return ownNativeFile(start, "keyring.cjs");
}

/**
 * Resolve the installed target-platform dependency when staging, never at build time.
 * A copied runtime's own native/ binary is used first (see ownNativeFile).
 */
export function keyringNativeBinary(start = dirname(fileURLToPath(import.meta.url))): string {
  const own = ownNativeFile(start, "keyring.node");
  if (own) return own;
  let packagePath: string;
  try {
    packagePath = require.resolve("@napi-rs/keyring");
    require(packagePath);
  } catch {
    throw new Error(MISSING);
  }
  const entry = require.cache[packagePath];
  const binary = entry?.children.find(
    (child) => child.filename.endsWith(".node") && child.filename.includes("keyring"),
  );
  if (!binary || !existsSync(binary.filename)) throw new Error(MISSING);
  return binary.filename;
}
