import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { agentSetup } from '../src/main/agent-setup';

void test('setup quotes local paths and only accepts known formats', () => {
  const helper = "/Applications/user's app/bridge.cjs";
  const data = '/path with spaces';
  const command = "node '/Applications/user'\\''s app/bridge.cjs' --user-data '/path with spaces'";
  assert.deepEqual(JSON.parse(agentSetup('json', helper, data)), {
    mcpServers: { browserclaw: { command: 'node', args: [helper, '--user-data', data] } },
  });
  assert.equal(agentSetup('stdio', helper, data), command);
  for (const cli of ['claude', 'codex', 'grok']) {
    assert.equal(agentSetup(cli, helper, data), `${cli} mcp add browserclaw -- ${command}`);
  }
  assert.throws(() => agentSetup('unknown', helper, data), /Unknown agent setup format/);
});

void test('a local MCP client can launch the helper from the copied JSON without selecting a model', () => {
  const config = JSON.parse(
    agentSetup('json', resolve('dist/tools/scripts/codex-mcp.cjs'), join(process.cwd(), 'test data')),
  ) as {
    mcpServers: { browserclaw: { command: string; args: string[] } };
  };
  const { command, args } = config.mcpServers.browserclaw;
  const input =
    [
      {
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'local-client', version: '1' } },
      },
      { method: 'notifications/initialized' },
      { id: 2, method: 'tools/list' },
    ]
      .map((frame) => JSON.stringify({ jsonrpc: '2.0', ...frame }))
      .join('\n') + '\n';
  const replies = execFileSync(command, args, { input, encoding: 'utf8', timeout: 10000 }).trim().split('\n');
  const list = JSON.parse(replies[1] ?? 'null') as { result: { tools: { name: string }[] } };
  assert.deepEqual(list.result.tools.map((tool) => tool.name).sort(), [
    'browser_status',
    'read_shared_page',
    'wait_for_control',
  ]);
});
