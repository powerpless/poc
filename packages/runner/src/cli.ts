import { Runner } from './runner.ts';

const hubUrl = process.env.HUB_URL ?? 'http://localhost:8787';
const token = process.env.HUB_TOKEN ?? process.env.HUB_ADMIN_TOKEN ?? '';
if (!token) {
  console.error('Set HUB_TOKEN (the hub admin token).');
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

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    runner.stop();
    process.exit(0);
  });
}
