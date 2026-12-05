// Default worker roots: the folders a Yap Lord worker may start in and find_folder lists, when the
// bridge's config.json sets no `workerRoots`. Only the common project folders in the home folder
// that exist on this machine. None existing = no worker can start until workerRoots is configured.
import { realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Home-relative project folders tried, in this order. */
export const DEFAULT_ROOT_NAMES = ['code', 'projects', 'dev', 'src', 'Developer'] as const;

export function defaultWorkerRoots(home = os.homedir()): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const name of DEFAULT_ROOT_NAMES) {
    const p = path.join(home, name);
    try {
      if (!statSync(p).isDirectory()) continue;
      // ~/dev as a link to ~/code (or a case-insensitive twin) is listed once.
      const real = realpathSync.native(p);
      if (seen.has(real)) continue;
      seen.add(real);
      out.push(p);
    } catch {
      /* not there */
    }
  }
  return out;
}
