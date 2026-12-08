import { Runner } from './runner.ts';

const hubUrl = process.env.HUB_URL ?? 'http://localhost:8787';
// The runner's own token (issued by the hub: npm run runner:token). HUB_TOKEN is the old name.
const token = process.env.RUNNER_TOKEN ?? process.env.HUB_TOKEN ?? '';
if (!token) {
  console.error('Set RUNNER_TOKEN — issue one on the hub machine with: npm run runner:token');
  process.exit(1);
}
if (process.env.HUB_ADMIN_TOKEN && token === process.env.HUB_ADMIN_TOKEN) {
  console.error('RUNNER_TOKEN must not be the admin token. Issue a separate runner token: npm run runner:token');
  process.exit(1);
}

const runner = new Runner({
  hubUrl,
  token,
  workspace: process.env.RUNNER_WORKSPACE ?? './data/workspace',
  mcpUrl: process.env.RUNNER_MCP_URL,
  turnTimeoutMs: process.env.RUNNER_TURN_TIMEOUT_MIN ? Number(process.env.RUNNER_TURN_TIMEOUT_MIN) * 60_000 : undefined,
});
await runner.start();

// Graceful stop: agent CLIs and tool processes are stopped with their child processes; running tool
// executions are reported as INTERRUPTED. Signals in a console, "shutdown" on stdin from the supervisor.
let stopping = false;
const shutdown = (why: string) => {
  if (stopping) return;
  stopping = true;
  console.log(`[runner] shutting down (${why})`);
  runner.stop();
  setTimeout(() => process.exit(0), 1500);
};
for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK'] as const) process.on(sig, () => shutdown(sig));
if (process.env.AGENT_HUB_SUPERVISED === '1') {
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => String(d).includes('shutdown') && shutdown('supervisor'));
}
