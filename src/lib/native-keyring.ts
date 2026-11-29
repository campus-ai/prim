import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
export const KEYRING_LOADER = 'module.exports = require("./keyring.node");\n';
export const KEYRING_NATIVE_FILES = ["native/keyring.cjs", "native/keyring.node"] as const;

const MISSING =
  "Cannot stage the native credential store; reinstall Prim with optional dependencies enabled.";

/**
 * Resolve the installed target-platform dependency when staging, never at build time.
 * A copied runtime's own native/ folder is used first, but the search stops at the
 * package (or copied runtime) root, the first folder with a package.json, so a
 * native/keyring.node in a project or prefix around the install is never picked up.
 */
export function keyringNativeBinary(start = dirname(fileURLToPath(import.meta.url))): string {
  let directory = start;
  for (let depth = 0; depth < 5; depth++) {
    const binary = join(directory, "native", "keyring.node");
    if (existsSync(binary)) return binary;
    if (existsSync(join(directory, "package.json"))) break;
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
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
