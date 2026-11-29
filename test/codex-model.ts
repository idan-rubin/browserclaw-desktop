// A local Responses API fixture drives the public Codex CLI through one real MCP call.
// The marker enters the conversation only through the tool result.
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const namespace = 'mcp__browserclaw_desktop';
const tool = 'read_shared_page';
const callId = 'desktop-fixture-call';

interface RunOptions {
  cwd: string;
  codexHome: string;
  expectedText: string;
  onToolCall?: () => Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function streamItem(response: ServerResponse, item: Record<string, unknown>, id: string): void {
  const events = [
    { type: 'response.created', response: { id } },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id, status: 'completed', output: [item] } },
  ];
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
}

async function requestBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!isRecord(body)) throw new Error('Codex sent an invalid Responses request.');
  return body;
}

export async function runCodexRead({ cwd, codexHome, expectedText, onToolCall }: RunOptions): Promise<void> {
  if (expectedText === '') throw new Error('The test requires a nonempty marker.');
  let requested = false;
  const fixture = { verified: false };
  let failure: Error | undefined;

  async function respond(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method !== 'POST' || request.url !== '/v1/responses') {
      response.writeHead(404).end();
      return;
    }
    const { input, tools } = await requestBody(request);
    if (!Array.isArray(input)) throw new Error('Codex omitted the conversation.');
    if (!requested) {
      if (JSON.stringify(input).includes(expectedText)) throw new Error('The prompt already contained the marker.');
      const group: unknown = Array.isArray(tools)
        ? tools.find((t: unknown) => isRecord(t) && t.name === namespace)
        : null;
      if (
        !isRecord(group) ||
        !Array.isArray(group.tools) ||
        !group.tools.some((t: unknown) => isRecord(t) && t.name === tool)
      ) {
        throw new Error('Codex did not discover the Desktop MCP read tool.');
      }
      await onToolCall?.();
      requested = true;
      streamItem(
        response,
        { type: 'function_call', namespace, name: tool, call_id: callId, arguments: '{}' },
        'resp_1',
      );
      return;
    }
    const read: unknown = input.find(
      (i: unknown) => isRecord(i) && i.type === 'function_call_output' && i.call_id === callId,
    );
    if (!isRecord(read) || !JSON.stringify(read.output ?? null).includes(expectedText)) {
      throw new Error('The MCP result received by Codex did not contain the signed-in report marker.');
    }
    fixture.verified = true;
    streamItem(
      response,
      {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: expectedText, annotations: [] }],
      },
      'resp_2',
    );
  }

  const model = createServer((request, response) => {
    void respond(request, response).catch((error: unknown) => {
      failure = error instanceof Error ? error : new Error('The local Responses fixture failed.');
      response.writeHead(400).end();
    });
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  try {
    const address = model.address();
    if (address === null || typeof address === 'string') throw new Error('The local model did not start.');
    const args = [
      'exec',
      '--ephemeral',
      '--skip-git-repo-check',
      '--disable',
      'plugins',
      '--sandbox',
      'read-only',
      '-c',
      'project_doc_max_bytes=0',
      '-c',
      'model_provider="fixture"',
      '-c',
      'model_providers.fixture.name="Local test model"',
      '-c',
      'model_providers.fixture.wire_api="responses"',
      '-c',
      `model_providers.fixture.base_url="http://127.0.0.1:${String(address.port)}/v1"`,
      '-c',
      `mcp_servers.browserclaw_desktop.tools.${tool}.approval_mode="approve"`,
      '--model',
      'gpt-5.4',
      'Read the shared report with BrowserClaw Desktop and return its verification marker.',
    ];
    // Use only the disposable Codex configuration and loopback provider, with no account credentials.
    const run = exec(process.env.CODEX_CLI ?? 'codex', args, {
      cwd,
      timeout: 60_000,
      env: { PATH: process.env.PATH, HOME: codexHome, CODEX_HOME: codexHome, NO_PROXY: '127.0.0.1,localhost' },
    });
    run.child.stdin?.end();
    const { stdout } = await run.catch(() => {
      throw failure ?? new Error('The offline Codex CLI exited before completing the read.');
    });
    if (!fixture.verified || stdout.trim() !== expectedText)
      throw new Error('The Codex CLI did not return the signed-in report marker.');
  } finally {
    model.closeAllConnections();
    model.close();
  }
}
