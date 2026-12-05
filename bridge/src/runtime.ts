// Where the bridge finds its own files and how it starts itself again. Two shapes:
// - a git checkout: node runs the TypeScript sources, files sit next to them in the repo.
// - the compiled `clusty` binary (scripts/build-binary.mjs, bun build --compile): src/bin.ts sets
//   globalThis.__CLUSTY_COMPILED before any other module loads, every repo file the bridge reads at
//   runtime is embedded (/$bunfs/...) and listed by its repo-relative path.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

interface Compiled {
  version: string;
  /** Repo-relative path ("bridge/src/hooks/claude-hook.mjs") to the embedded file. */
  assets: Record<string, string>;
}

const COMPILED_INFO = (globalThis as { __CLUSTY_COMPILED?: Compiled }).__CLUSTY_COMPILED;
/** True inside the compiled `clusty` binary. */
export const COMPILED = !!COMPILED_INFO;
/** The release version stamped by the build, "dev" in a checkout. */
export const VERSION = COMPILED_INFO?.version ?? "dev";

// bridge/src in a checkout. Never used in the binary (every module there shares one import.meta.url).
const SRC = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(SRC, "..", "..");

/** A file of the repo by its repo-relative path: the embedded copy in the binary, else the checkout's. */
export function repoFile(rel: string): string {
  if (COMPILED_INFO) {
    const p = COMPILED_INFO.assets[rel];
    if (!p) throw new Error(`clusty ${VERSION}: ${rel} is not embedded in this binary`);
    return p;
  }
  return path.join(REPO, rel);
}

/**
 * The argv that runs this CLI again: `[clusty]` for the binary, else
 * `[node, --disable-sigusr1, --disable-warning=ExperimentalWarning, <entry>]` with the light pty entry
 * or the full cli.ts.
 */
export function selfArgv(entry: "cli" | "pty"): string[] {
  if (COMPILED_INFO) return [process.execPath];
  return [process.execPath, "--disable-sigusr1", "--disable-warning=ExperimentalWarning", path.join(SRC, entry === "cli" ? "cli.ts" : "pty/main.ts")];
}

/** The launcher the shims call by absolute path: the binary itself, or bin/clusty in a checkout. */
export const CLUSTY_LAUNCHER = COMPILED_INFO ? process.execPath : path.join(REPO, "bridge", "bin", "clusty");

/** Folder the bridge runs in (LaunchAgent WorkingDirectory): the checkout's bridge/, the home folder for the binary. */
export const WORK_DIR = COMPILED_INFO ? os.homedir() : path.join(REPO, "bridge");

/**
 * True when a module is the process entry point (`node <file>`). Always false in the binary, where
 * every bundled module reports the binary's own path as import.meta.url.
 */
export function isEntry(metaUrl: string): boolean {
  if (COMPILED_INFO) return false;
  try {
    return !!process.argv[1] && fs.realpathSync(fileURLToPath(metaUrl)) === fs.realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}
