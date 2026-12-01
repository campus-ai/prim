import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { HOOK_RUNTIME_ENTRIES, stageHookRuntime } from "./hook-runtime.js";
import { keyringLoaderPath } from "./machine-credentials.js";

const roots: string[] = [];

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "prim-keyring-loader-"));
  roots.push(root);
  return root;
}

/** A hook runtime staged the way setup stages it, with its own native/ keyring. */
function stagedHookRuntime(root: string) {
  const sourceDir = join(root, "source");
  for (const target of Object.values(HOOK_RUNTIME_ENTRIES)) {
    const path = join(sourceDir, target.replace(/^dist\//u, ""));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "process.exit(0);\n");
  }
  const env = { HOME: join(root, "home"), PRIM_CONFIG_DIR: join(root, "config") };
  const staged = stageHookRuntime({ sourceDir, version: "1.2.3", nodePath: process.execPath, env });
  return { env, loader: join(staged.releaseDir, "native", "keyring.cjs") };
}

/** The launchd daemon's release folder: one bundle and a manifest, no native/, no node_modules. */
function stagedDaemonDir(root: string): string {
  const dir = join(root, "data", "prim", "runtime", "releases", "release-0123456789abcdef");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "manifest.json"), "{}\n");
  writeFileSync(join(dir, "prim-daemon-server"), "\n");
  return dir;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("keyringLoaderPath", () => {
  it("gives the staged launchd daemon the hook runtime's keyring", () => {
    const root = temporaryRoot();
    const hooks = stagedHookRuntime(root);
    const daemonDir = stagedDaemonDir(root);

    const loader = keyringLoaderPath(daemonDir, { env: hooks.env });
    expect(loader).toBe(hooks.loader);
    const keyring = createRequire(join(daemonDir, "prim-daemon-server"))(loader as string) as {
      AsyncEntry?: unknown;
    };
    expect(typeof keyring.AsyncEntry).toBe("function");
  });

  it("leaves the staged daemon on the package name when no hook runtime is staged", () => {
    const root = temporaryRoot();
    const env = { HOME: join(root, "home"), PRIM_CONFIG_DIR: join(root, "config") };
    expect(keyringLoaderPath(stagedDaemonDir(root), { env })).toBeUndefined();
  });

  it("keeps a copied runtime on its own native loader", () => {
    const root = temporaryRoot();
    const hooks = stagedHookRuntime(root);
    const own = join(root, "copy", "native", "keyring.cjs");
    mkdirSync(join(root, "copy", "dist", "hooks"), { recursive: true });
    mkdirSync(dirname(own), { recursive: true });
    writeFileSync(own, "module.exports = {};\n");
    expect(keyringLoaderPath(join(root, "copy", "dist", "hooks"), { env: hooks.env })).toBe(own);
  });

  it("keeps an install that resolves @napi-rs/keyring on the package name", () => {
    const root = temporaryRoot();
    const hooks = stagedHookRuntime(root);
    const installed = dirname(fileURLToPath(import.meta.url));
    expect(keyringLoaderPath(installed, { env: hooks.env })).toBeUndefined();
  });
});
