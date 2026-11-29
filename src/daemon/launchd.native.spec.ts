import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { keyringNativeBinary } from "../lib/native-keyring.js";
import { removeDaemonRuntime, stageRuntime } from "./launchd.js";

const temporaryRoots: string[] = [];

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}
function mode(path: string): number {
  return statSync(path).mode & 0o777;
}
function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "prim-launchd-native-"));
  temporaryRoots.push(root);
  return root;
}
function stagingOptions() {
  const root = temporaryRoot();
  const homeDir = join(root, "home");
  const daemonSource = join(root, "daemon.js");
  const nodePath = join(root, "node");
  writeFileSync(daemonSource, "daemon-v1\n");
  writeFileSync(nodePath, "#!/bin/sh\n", { mode: 0o700 });
  return {
    root,
    daemonSource,
    nodePath,
    version: "1.2.3",
    homeDir,
    env: { XDG_DATA_HOME: join(homeDir, "data") },
  };
}
/** The search keyringEntry (machine-credentials.ts) makes from the staged daemon's folder. */
function loaderFoundBy(daemonPath: string): string | undefined {
  let directory = dirname(daemonPath);
  for (let depth = 0; depth < 5; depth++) {
    const loader = join(directory, "native", "keyring.cjs");
    if (existsSync(loader)) return loader;
    directory = dirname(directory);
  }
  return undefined;
}
function removal(options: ReturnType<typeof stagingOptions>) {
  return { homeDir: options.homeDir, env: options.env, uid: 501 };
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("native credential store for the launchd daemon", () => {
  it("stages the keyring where the staged daemon finds it, leaving the release layout as it was", () => {
    const options = stagingOptions();
    const staged = stageRuntime(options);
    const nativeDir = join(staged.paths.dataDir, "native");
    const loader = join(nativeDir, "keyring.cjs");
    const binary = join(nativeDir, "keyring.node");

    expect(loaderFoundBy(staged.daemonPath)).toBe(realpathSync(loader));
    expect(readdirSync(nativeDir).sort()).toEqual(["keyring.cjs", "keyring.node"]);
    expect([nativeDir, loader, binary].map(mode)).toEqual([0o700, 0o600, 0o600]);
    expect(sha256(readFileSync(binary))).toBe(sha256(readFileSync(keyringNativeBinary())));
    const keyring = createRequire(staged.daemonPath)(loader) as { AsyncEntry?: unknown };
    expect(typeof keyring.AsyncEntry).toBe("function");

    // Every earlier build stages, and recognises, exactly these two files and manifest keys.
    expect(readdirSync(dirname(staged.daemonPath)).sort()).toEqual([
      "manifest.json",
      "prim-daemon-server",
    ]);
    expect(Object.keys(staged.manifest)).toEqual([
      "schemaVersion",
      "version",
      "nodePath",
      "daemonFile",
      "daemonSha256",
      "stagedAt",
    ]);
    expect(stageRuntime(options)).toMatchObject({ changed: false, daemonPath: staged.daemonPath });
  });

  it("puts back a missing keyring binary on the next ensure without restaging the daemon", () => {
    const options = stagingOptions();
    const staged = stageRuntime(options);
    rmSync(join(staged.paths.dataDir, "native", "keyring.node"));

    expect(stageRuntime(options)).toMatchObject({ changed: false, daemonPath: staged.daemonPath });
    expect(existsSync(join(staged.paths.dataDir, "native", "keyring.node"))).toBe(true);
  });

  it("still stages and starts the daemon when the keyring binary cannot be found", () => {
    const options = stagingOptions();
    const staged = stageRuntime({ ...options, keyringBinary: null });
    expect(existsSync(staged.daemonPath)).toBe(true);
    expect(existsSync(join(staged.paths.dataDir, "native"))).toBe(false);
  });

  it("uninstalls a runtime holding releases from earlier builds beside the current one", async () => {
    const options = stagingOptions();
    const first = stageRuntime(options);
    writeFileSync(options.daemonSource, "daemon-v2\n");
    const second = stageRuntime({ ...options, version: "1.2.4" });
    expect(readdirSync(first.paths.releasesDir)).toHaveLength(2);
    expect(dirname(second.daemonPath)).not.toBe(dirname(first.daemonPath));

    await expect(removeDaemonRuntime(removal(options))).resolves.toMatchObject({ changed: true });
    expect(existsSync(first.paths.runtimeDir)).toBe(false);
    expect(existsSync(join(first.paths.dataDir, "native"))).toBe(false);
  });

  it("refuses to remove a native folder holding foreign files", async () => {
    const options = stagingOptions();
    const staged = stageRuntime(options);
    const foreign = join(staged.paths.dataDir, "native", "foreign.txt");
    writeFileSync(foreign, "keep me\n");
    await expect(removeDaemonRuntime(removal(options))).rejects.toThrow(
      "native credential store with unrecognized entries",
    );
    expect(readFileSync(foreign, "utf8")).toBe("keep me\n");

    rmSync(foreign);
    await expect(removeDaemonRuntime(removal(options))).resolves.toMatchObject({ changed: true });
    expect(existsSync(join(staged.paths.dataDir, "native"))).toBe(false);
  });

  it("never takes a keyring binary from a folder above the installed package", () => {
    const project = temporaryRoot();
    const packageRoot = join(project, "node_modules", "@primitive.ai", "prim");
    mkdirSync(join(packageRoot, "dist"), { recursive: true });
    writeFileSync(join(packageRoot, "package.json"), '{"name":"@primitive.ai/prim"}\n');
    mkdirSync(join(project, "native"));
    const planted = join(project, "native", "keyring.node");
    writeFileSync(planted, "not prim's\n");

    expect(keyringNativeBinary(join(packageRoot, "dist"))).not.toBe(planted);

    mkdirSync(join(packageRoot, "native"));
    const own = join(packageRoot, "native", "keyring.node");
    writeFileSync(own, "a copied runtime's own\n");
    expect(keyringNativeBinary(join(packageRoot, "dist"))).toBe(own);
  });
});
