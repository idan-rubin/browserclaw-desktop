// Builds the browserclaw-agent service and stages a production copy in .stage/service:
// compiled code plus production dependencies only. The app runs that copy from source,
// and electron-builder ships it as Resources/service.
//
// The service comes from the browserclaw-agent commit pinned in agent-service.json.
// To build from a local checkout instead, set BROWSERCLAW_AGENT_DIR to its path.
import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

interface AgentPin {
  repository: string;
  commit: string;
}

const root = resolve(__dirname, '..');
const stage = join(root, '.stage', 'service');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

function run(command: string, args: string[], cwd: string): void {
  execFileSync(command, args, { cwd, stdio: 'inherit' });
}

function readPin(): AgentPin {
  const parsed: unknown = JSON.parse(readFileSync(join(root, 'agent-service.json'), 'utf8'));
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('repository' in parsed) ||
    !('commit' in parsed) ||
    typeof parsed.repository !== 'string' ||
    typeof parsed.commit !== 'string' ||
    !/^[0-9a-f]{40}$/.test(parsed.commit)
  ) {
    throw new Error('agent-service.json must name a repository and a full 40-character commit.');
  }
  return { repository: parsed.repository, commit: parsed.commit };
}

function checkedOutCommit(dir: string): string {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8', stdio: 'pipe' }).trim();
  } catch {
    return '';
  }
}

/** Returns a browserclaw-agent checkout: the local override, or the pinned commit. */
function agentCheckout(): string {
  const local = process.env.BROWSERCLAW_AGENT_DIR;
  if (local !== undefined && local !== '') {
    console.log(`Building the agent service from the local checkout at ${resolve(local)}`);
    return resolve(local);
  }

  const pin = readPin();
  const dir = join(root, '.stage', 'agent-src');
  if (existsSync(join(dir, '.git')) && checkedOutCommit(dir) === pin.commit) return dir;

  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  run('git', ['init', '--quiet'], dir);
  run('git', ['remote', 'add', 'origin', pin.repository], dir);
  run('git', ['fetch', '--quiet', '--depth', '1', 'origin', pin.commit], dir);
  run('git', ['checkout', '--quiet', '--detach', 'FETCH_HEAD'], dir);
  return dir;
}

const agent = agentCheckout();
const service = join(agent, 'src', 'Services', 'Browser');

run(npm, ['ci', '--no-audit', '--no-fund'], service);
run(npm, ['run', 'build'], service);

rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });
cpSync(join(service, 'dist'), join(stage, 'dist'), {
  recursive: true,
  filter: (source) => !source.endsWith('.map') && !source.endsWith('.d.ts'),
});
for (const file of ['package.json', 'package-lock.json']) {
  copyFileSync(join(service, file), join(stage, file));
}
copyFileSync(join(agent, 'LICENSE'), join(stage, 'LICENSE'));
run(npm, ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], stage);

console.log(`Staged the agent service in ${stage}`);
