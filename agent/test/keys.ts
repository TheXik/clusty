import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** The Anthropic API key file Yap Lord needs for its Claude brain (never the subscription login). */
export function claudeKey(root: string, key = 'sk-ant-test-0123456789abcdefghijklmnop'): void {
  mkdirSync(path.join(root, 'keys'), { recursive: true, mode: 0o700 });
  writeFileSync(path.join(root, 'keys', 'anthropic'), key, { mode: 0o600 });
}
