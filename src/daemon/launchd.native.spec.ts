import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { removeDaemonRuntime, stageRuntime } from "./launchd.js";

const temporaryRoots: string[] = [];

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}
function mode(path: string): number {
  return statSync(path).mode & 0o777;
}
function stagingOptions() {
  const root = mkdtempSync(join(tmpdir(), "prim-launchd-native-"));
  temporaryRoots.push(root);
  const homeDir = join(root, "home");
  const daemonSource = join(root, "daemon.js");
  const nodePath = join(root, "node");
  writeFileSync(daemonSource, "daemon-v1\n");
  writeFileSync(nodePath, "#!/bin/sh\n", { mode: 0o700 });
  return {
    daemonSource,
    nodePath,
    version: "1.2.3",
    homeDir,
    env: { XDG_DATA_HOME: join(homeDir, "data") },
  };
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("native credential store in the daemon runtime", () => {
  it("stages the keyring loader and binary where the staged daemon looks for them", () => {
    const options = stagingOptions();
    const staged = stageRuntime(options);
    const releaseDir = dirname(staged.daemonPath);
    const nativeDir = join(releaseDir, "native");
    // The daemon resolves native/keyring.cjs from the folders above its own file.
    const loader = join(nativeDir, "keyring.cjs");
    const binary = join(nativeDir, "keyring.node");
    expect(readdirSync(releaseDir).sort()).toEqual([
      "manifest.json",
      "native",
      "prim-daemon-server",
    ]);
    expect(readdirSync(nativeDir).sort()).toEqual(["keyring.cjs", "keyring.node"]);
    expect([nativeDir, loader, binary].map(mode)).toEqual([0o700, 0o600, 0o600]);
    expect(staged.manifest.native).toEqual({
      "native/keyring.cjs": sha256(readFileSync(loader)),
      "native/keyring.node": sha256(readFileSync(binary)),
    });
    const keyring = createRequire(staged.daemonPath)(loader) as { AsyncEntry?: unknown };
    expect(typeof keyring.AsyncEntry).toBe("function");

    expect(stageRuntime(options)).toMatchObject({ changed: false, daemonPath: staged.daemonPath });
  });

  it("restages a current runtime whose native credential store is missing", () => {
    const options = stagingOptions();
    const staged = stageRuntime(options);
    rmSync(join(dirname(staged.daemonPath), "native", "keyring.node"));

    const repaired = stageRuntime(options);
    expect(repaired.changed).toBe(true);
    expect(repaired.daemonPath).not.toBe(staged.daemonPath);
    expect(existsSync(join(dirname(repaired.daemonPath), "native", "keyring.node"))).toBe(true);
  });

  it("restages a runtime that was staged as a manifest and a daemon alone", () => {
    const options = stagingOptions();
    const staged = stageRuntime(options);
    const releaseDir = dirname(staged.daemonPath);
    const { native: _native, ...twoFileManifest } = staged.manifest;
    writeFileSync(
      join(releaseDir, "manifest.json"),
      `${JSON.stringify(twoFileManifest, null, 2)}\n`,
    );
    rmSync(join(releaseDir, "native"), { recursive: true });

    const restaged = stageRuntime(options);
    expect(restaged.changed).toBe(true);
    expect(restaged.daemonPath).not.toBe(staged.daemonPath);
    expect(existsSync(join(dirname(restaged.daemonPath), "native", "keyring.cjs"))).toBe(true);
  });

  it("removes a staged runtime with its native files, but not one holding foreign files", async () => {
    const options = stagingOptions();
    const staged = stageRuntime(options);
    const foreign = join(dirname(staged.daemonPath), "native", "foreign.txt");
    writeFileSync(foreign, "keep me\n");
    const removal = { homeDir: options.homeDir, env: options.env, uid: 501 };
    await expect(removeDaemonRuntime(removal)).rejects.toThrow("unrecognized daemon release");
    expect(readFileSync(foreign, "utf8")).toBe("keep me\n");

    rmSync(foreign);
    await expect(removeDaemonRuntime(removal)).resolves.toMatchObject({ changed: true });
    expect(existsSync(staged.paths.runtimeDir)).toBe(false);
  });
});
