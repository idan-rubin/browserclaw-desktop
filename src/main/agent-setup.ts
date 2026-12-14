export function agentSetup(format: unknown, server: string, userData: string): string {
  const args = [server, '--user-data', userData];
  if (format === 'json') {
    return JSON.stringify({ mcpServers: { browserclaw: { command: 'node', args } } }, null, 2);
  }
  const quote = (value: string): string => "'" + value.replaceAll("'", "'\\''") + "'";
  const command = `node ${quote(server)} --user-data ${quote(userData)}`;
  switch (format) {
    case 'stdio':
      return command;
    case 'claude':
    case 'codex':
    case 'grok':
      return `${format} mcp add browserclaw -- ${command}`;
    default:
      throw new Error('Unknown agent setup format.');
  }
}
