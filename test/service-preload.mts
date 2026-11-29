import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

interface LlmModule {
  BYOK_PROVIDERS: Record<string, { baseURL: string } | undefined>;
}

const dist = process.env.BROWSERCLAW_SERVICE_DIST;
const baseUrl = process.env.BROWSERCLAW_TEST_LLM_BASE_URL;
if (dist === undefined || baseUrl === undefined) {
  throw new Error('BROWSERCLAW_SERVICE_DIST and BROWSERCLAW_TEST_LLM_BASE_URL are required.');
}

const llm = (await import(pathToFileURL(join(dist, 'llm.js')).href)) as LlmModule;
const openai = llm.BYOK_PROVIDERS.openai;
if (openai === undefined) throw new Error('The service no longer has an "openai" provider.');
openai.baseURL = baseUrl;
