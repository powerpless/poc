// Test stand-in for codex / claude: does nothing (no LLM, no network, no files) and ends the turn after a
// moment. Used by tests that drive the agents themselves through MCP, so a workflow start cannot launch a real CLI.
process.stdin.resume();
process.stdin.on('data', () => {});
setTimeout(() => process.exit(0), 1500);
