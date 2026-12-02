import { once } from 'node:events';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { codexCli, exec } from './harness';

const namespace = 'mcp__browserclaw';
const callId = 'browserclaw-fixture-call';
const finalMessage = 'Done.';

interface RunOptions {
  cwd: string;
  codexHome: string;
  tool: string;
  prompt: string;
  onToolCall?: () => Promise<void>;
}

interface Run {
  // What the browserclaw tool returned to Codex.
  output: string;
  // Everything Codex sent to the model, one entry per request.
  modelInput: string[];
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

// Runs the real Codex CLI against a local model that calls one browserclaw tool and then finishes.
export async function callBrowserclawTool({ cwd, codexHome, tool, prompt, onToolCall }: RunOptions): Promise<Run> {
  const modelInput: string[] = [];
  let output: string | undefined;
  let failure: Error | undefined;

  async function respond(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method !== 'POST' || request.url !== '/v1/responses') {
      response.writeHead(404).end();
      return;
    }
    const { input, tools } = await requestBody(request);
    if (!Array.isArray(input)) throw new Error('Codex omitted the conversation.');
    modelInput.push(JSON.stringify(input));
    if (modelInput.length === 1) {
      const group: unknown = Array.isArray(tools)
        ? tools.find((t: unknown) => isRecord(t) && t.name === namespace)
        : null;
      if (
        !isRecord(group) ||
        !Array.isArray(group.tools) ||
        !group.tools.some((t: unknown) => isRecord(t) && t.name === tool)
      ) {
        throw new Error(`Codex did not discover the browserclaw ${tool} tool.`);
      }
      await onToolCall?.();
      streamItem(
        response,
        { type: 'function_call', namespace, name: tool, call_id: callId, arguments: '{}' },
        'resp_1',
      );
      return;
    }
    const result: unknown = input.find(
      (i: unknown) => isRecord(i) && i.type === 'function_call_output' && i.call_id === callId,
    );
    if (!isRecord(result)) throw new Error(`Codex did not return the result of ${tool}.`);
    output = JSON.stringify(result.output ?? null);
    streamItem(
      response,
      {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: finalMessage, annotations: [] }],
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
      `mcp_servers.browserclaw.tools.${tool}.approval_mode="approve"`,
      '--model',
      'gpt-5.4',
      prompt,
    ];
    const accountFreeEnv = {
      PATH: process.env.PATH,
      HOME: codexHome,
      CODEX_HOME: codexHome,
      NO_PROXY: '127.0.0.1,localhost',
    };
    const run = exec(codexCli, args, { cwd, timeout: 90_000, env: accountFreeEnv });
    run.child.stdin?.end();
    const { stdout } = await run.catch(() => {
      throw failure ?? new Error(`The offline Codex CLI exited before completing ${tool}.`);
    });
    if (output === undefined || stdout.trim() !== finalMessage)
      throw new Error(`The Codex CLI did not finish after calling ${tool}.`);
    return { output, modelInput };
  } finally {
    model.closeAllConnections();
    model.close();
  }
}
