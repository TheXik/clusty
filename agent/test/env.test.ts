import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CHILD_FLAGS, childEnv } from '../src/env.ts';

test('A15: the child env is an allowlist, every provider, routing, token and session variable is dropped', () => {
  const base: Record<string, string> = {
    HOME: '/Users/x', USER: 'x', LOGNAME: 'x', PATH: '/bin', SHELL: '/bin/zsh', TMPDIR: '/tmp', LANG: 'en_US.UTF-8', LC_ALL: 'C', TERM: 'xterm',
    __CF_USER_TEXT_ENCODING: '0x1F5:0:0',
    ANTHROPIC_API_KEY: 'k', ANTHROPIC_AUTH_TOKEN: 't', ANTHROPIC_BASE_URL: 'u', ANTHROPIC_UNIX_SOCKET: 's', ANTHROPIC_CUSTOM_HEADERS: 'h',
    ANTHROPIC_BEDROCK_BASE_URL: 'b', ANTHROPIC_VERTEX_BASE_URL: 'v',
    CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_USE_VERTEX: '1', CLAUDE_CODE_USE_FOUNDRY: '1', CLAUDE_CODE_USE_ANTHROPIC_AWS: '1',
    CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD: '1', CLAUDE_CODE_USE_MANTLE: '1', CLAUDE_CODE_USE_GATEWAY: '1',
    CLAUDE_CONFIG_DIR: '/evil', CLAUDE_CODE_OAUTH_TOKEN: 'o', CLAUDE_CODE_MESSAGING_SOCKET: 'm', CLAUDE_CODE_MESSAGING_TOKEN: 'mt',
    CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_PID: '1', SESSION_ID: 's',
    AWS_ACCESS_KEY_ID: 'a', AWS_PROFILE: 'p', HTTPS_PROXY: 'http://p', HTTP_PROXY: 'http://p', https_proxy: 'p', ALL_PROXY: 'p', NO_PROXY: 'x',
    NODE_OPTIONS: '--require /evil.js', NODE_EXTRA_CA_CERTS: '/ca', GH_TOKEN: 'g',
  };
  const env = childEnv(base);
  for (const k of Object.keys(env)) {
    assert.ok(['HOME', 'USER', 'LOGNAME', 'PATH', 'SHELL', 'TMPDIR', 'LANG', 'LC_ALL', 'TERM', '__CF_USER_TEXT_ENCODING', ...Object.keys(CHILD_FLAGS)].includes(k), k);
  }
  for (const k of Object.keys(base)) {
    if (/^(ANTHROPIC_|CLAUDE|AWS_|SESSION_ID|NODE_|GH_)|proxy/i.test(k)) assert.equal(env[k], undefined, k);
  }
  assert.equal(env.HOME, '/Users/x');
  assert.equal(env.DISABLE_NON_ESSENTIAL_MODEL_CALLS, '1');
  assert.equal(env.ENABLE_CLAUDEAI_MCP_SERVERS, 'false');
});

test('no ban risk: the only credential is the API key passed in, never one from the parent env', () => {
  assert.equal(childEnv({ HOME: '/h', ANTHROPIC_API_KEY: 'parent', CLAUDE_CODE_OAUTH_TOKEN: 'o' }).ANTHROPIC_API_KEY, undefined);
  const env = childEnv({ HOME: '/h', ANTHROPIC_API_KEY: 'parent', CLAUDE_CODE_OAUTH_TOKEN: 'o' }, 'sk-ant-mine');
  assert.equal(env.ANTHROPIC_API_KEY, 'sk-ant-mine');
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
});
