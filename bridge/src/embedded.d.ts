// The virtual module scripts/build-binary.mjs generates for the compiled binary. Only src/bin.ts
// imports it, and only the bun build resolves it: node never loads bin.ts.
declare module "clusty:embedded" {
  /** Release version stamped by the build. */
  export const VERSION: string;
  /** Repo-relative path to the embedded file (/$bunfs/...). */
  export const ASSETS: Record<string, string>;
}
