import { createHash } from "node:crypto";
import {
  chmodSync,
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
import { keyringLoaderPath, keyringNativeBinary } from "../lib/native-keyring.js";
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
/** The search earlier builds' daemons make for native/keyring.cjs from their own folder. */
function earlierDaemonsLoader(daemonPath: string): string | undefined {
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
    const nativeDir = join(staged.paths.dataDir, "daemon-keyring");
    const loader = join(nativeDir, "keyring.cjs");
    const binary = join(nativeDir, "keyring.node");

    expect(keyringLoaderPath(dirname(staged.daemonPath))).toBe(realpathSync(loader));
    expect(staged.keyringProblem).toBeUndefined();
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
    rmSync(join(staged.paths.dataDir, "daemon-keyring", "keyring.node"));

    expect(stageRuntime(options)).toMatchObject({ changed: false, daemonPath: staged.daemonPath });
    expect(existsSync(join(staged.paths.dataDir, "daemon-keyring", "keyring.node"))).toBe(true);
  });

  it("still stages the daemon, and says why, when the keyring binary cannot be found", () => {
    const options = stagingOptions();
    const staged = stageRuntime({ ...options, keyringBinary: null });
    expect(existsSync(staged.daemonPath)).toBe(true);
    expect(existsSync(join(staged.paths.dataDir, "daemon-keyring"))).toBe(false);
    expect(staged.keyringProblem).toContain("the keyring binary was not found");
  });

  it("still stages the daemon, and says why, when the keyring folder cannot be written", () => {
    const options = stagingOptions();
    const dataDir = join(options.env.XDG_DATA_HOME, "prim");
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, "daemon-keyring"), "a plain file\n");

    const staged = stageRuntime(options);
    expect(existsSync(staged.daemonPath)).toBe(true);
    expect(staged.keyringProblem).toContain("is not a directory");
    expect(readFileSync(join(dataDir, "daemon-keyring"), "utf8")).toBe("a plain file\n");
  });

  it("resets the mode of a staged keyring binary that is already current", () => {
    const options = stagingOptions();
    const staged = stageRuntime(options);
    const binary = join(staged.paths.dataDir, "daemon-keyring", "keyring.node");
    chmodSync(binary, 0o644);
    stageRuntime(options);
    expect(mode(binary)).toBe(0o600);
  });

  it("puts nothing where an earlier build's daemon would load it", () => {
    const options = stagingOptions();
    const staged = stageRuntime(options);
    expect(earlierDaemonsLoader(staged.daemonPath)).toBeUndefined();
  });

  it("uninstalls a keyring folder Finder has written .DS_Store into", async () => {
    const options = stagingOptions();
    const staged = stageRuntime(options);
    writeFileSync(join(staged.paths.dataDir, "daemon-keyring", ".DS_Store"), "finder\n");
    await expect(removeDaemonRuntime(removal(options))).resolves.toMatchObject({ changed: true });
    expect(existsSync(join(staged.paths.dataDir, "daemon-keyring"))).toBe(false);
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
    expect(existsSync(join(first.paths.dataDir, "daemon-keyring"))).toBe(false);
  });

  it("refuses to remove a keyring folder holding foreign files", async () => {
    const options = stagingOptions();
    const staged = stageRuntime(options);
    const foreign = join(staged.paths.dataDir, "daemon-keyring", "foreign.txt");
    writeFileSync(foreign, "keep me\n");
    await expect(removeDaemonRuntime(removal(options))).rejects.toThrow(
      "native credential store with unrecognized entries",
    );
    expect(readFileSync(foreign, "utf8")).toBe("keep me\n");

    rmSync(foreign);
    await expect(removeDaemonRuntime(removal(options))).resolves.toMatchObject({ changed: true });
    expect(existsSync(join(staged.paths.dataDir, "daemon-keyring"))).toBe(false);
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

  it("never loads a keyring loader from a folder above the installed package", () => {
    const project = temporaryRoot();
    const packageRoot = join(project, "node_modules", "@primitive.ai", "prim");
    mkdirSync(join(packageRoot, "dist", "hooks"), { recursive: true });
    writeFileSync(join(packageRoot, "package.json"), '{"name":"@primitive.ai/prim"}\n');
    mkdirSync(join(project, "native"));
    writeFileSync(join(project, "native", "keyring.cjs"), "throw new Error('not prim');\n");

    expect(keyringLoaderPath(join(packageRoot, "dist"))).toBeUndefined();

    // A copied hook runtime keeps its own native/ at its root, above dist/ and dist/hooks/.
    mkdirSync(join(packageRoot, "native"));
    const own = join(packageRoot, "native", "keyring.cjs");
    writeFileSync(own, "module.exports = {};\n");
    expect(keyringLoaderPath(join(packageRoot, "dist"))).toBe(own);
    expect(keyringLoaderPath(join(packageRoot, "dist", "hooks"))).toBe(own);
  });

  it("gives the staged daemon only its own data folder's keyring", () => {
    const options = stagingOptions();
    const staged = stageRuntime({ ...options, keyringBinary: null });
    const dataDir = staged.paths.dataDir;
    mkdirSync(join(dataDir, "native"));
    writeFileSync(join(dataDir, "native", "keyring.cjs"), "module.exports = {};\n");
    expect(keyringLoaderPath(dirname(staged.daemonPath))).toBeUndefined();
  });
});
