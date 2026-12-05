import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkWorkerCwd } from '../src/gate.ts';
import { DEFAULT_ROOT_NAMES, defaultWorkerRoots } from '../src/roots.ts';

test('default worker roots: only the common project folders that exist, in order, no duplicates', () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'roots-'));
  try {
    assert.deepEqual([...DEFAULT_ROOT_NAMES], ['code', 'projects', 'dev', 'src', 'Developer']);
    assert.deepEqual(defaultWorkerRoots(home), [], 'none exist: no roots');
    mkdirSync(path.join(home, 'projects'));
    mkdirSync(path.join(home, 'Developer'));
    writeFileSync(path.join(home, 'src'), 'a file, not a folder');
    symlinkSync(path.join(home, 'projects'), path.join(home, 'dev'));
    assert.deepEqual(defaultWorkerRoots(home), [path.join(home, 'projects'), path.join(home, 'Developer')]);
    mkdirSync(path.join(home, 'code'));
    assert.deepEqual(defaultWorkerRoots(home)[0], path.join(home, 'code'));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('no worker roots: a worker cannot start, with a message that says what to configure', async () => {
  await assert.rejects(checkWorkerCwd(os.tmpdir(), []), /no project folders are set up: set workerRoots/);
});
