import { Runner } from './runner.ts';

const hubUrl = process.env.HUB_URL ?? 'http://localhost:8787';
// The runner token (HUB_RUNNER_TOKEN on the hub). Legacy setups without a separate runner token use the admin token.
const token = process.env.HUB_TOKEN ?? process.env.HUB_RUNNER_TOKEN ?? process.env.HUB_ADMIN_TOKEN ?? '';
if (!token) {
  console.error('Set HUB_TOKEN (the hub runner token, HUB_RUNNER_TOKEN on the hub).');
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
