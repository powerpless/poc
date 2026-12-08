// End-to-end test of ElevenLabs media tools against a mock ElevenLabs API.
//   npx tsx scripts/media-flow.ts          protocol only (no LLM)
//   npx tsx scripts/media-flow.ts --live   additionally lets a real executor agent (claude) generate audio
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MediaMcpHost } from '../packages/runner/src/media-mcp.ts';
import { buildInvocation } from '../packages/runner/src/agents.ts';
import { Runner } from '../packages/runner/src/runner.ts';
import { DEFAULT_ELEVENLABS_SETTINGS, DEFAULT_PROVIDER_SETTINGS } from '../packages/shared/src/index.ts';

const LIVE = process.argv.includes('--live');
const KEY = 'sk_mock_key';
const FAKE_MP3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(4000, 7)]);
const calls: { path: string; body: any }[] = [];

// ---- mock ElevenLabs
const mock = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
  const url = new URL(req.url!, 'http://x');
  calls.push({ path: url.pathname + url.search, body });
  if (req.headers['xi-api-key'] !== KEY) return void res.writeHead(401, { 'content-type': 'application/json' }).end('{"detail":{"message":"Invalid API key"}}');
  if (url.pathname === '/v1/user/subscription')
    return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ tier: 'creator', character_count: 1200, character_limit: 100000, next_character_count_reset_unix: 1800000000 }));
  if (url.pathname === '/v1/voices')
    return void res
      .writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ voices: [{ voice_id: 'voice_anna', name: 'Anna', category: 'premade', labels: { accent: 'russian', gender: 'female' }, preview_url: null }] }));
  if (url.pathname.startsWith('/v1/text-to-speech/') || url.pathname === '/v1/sound-generation')
    return void res.writeHead(200, { 'content-type': 'audio/mpeg' }).end(FAKE_MP3);
  res.writeHead(404).end();
});
await new Promise<void>((ok) => mock.listen(0, '127.0.0.1', ok));
const MOCK_URL = `http://127.0.0.1:${(mock.address() as any).port}`;

// ---- hub
const PORT = 8990 + Math.floor(Math.random() * 100);
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = 'media-admin';
// The runner has its own token (never the admin token).
const RUNNER_TOKEN = `${ADMIN}-runner-token`;
const tokenFor = (path: string) => (String(path).includes('/api/runner/') ? RUNNER_TOKEN : ADMIN);
const dir = mkdtempSync(join(tmpdir(), 'hub-media-'));
const hub = spawn(process.execPath, ['--import', 'tsx', 'apps/hub/src/index.ts'], {
  env: { ...process.env, HUB_PORT: String(PORT), HUB_ADMIN_TOKEN: ADMIN, HUB_RUNNER_TOKEN: RUNNER_TOKEN, HUB_DB_PATH: join(dir, 'hub.db'), LOG_LEVEL: 'warn' },
  stdio: ['ignore', 'inherit', 'inherit'],
});

const assert = (cond: unknown, msg: string) => {
  if (!cond) throw new Error('ASSERT: ' + msg);
  console.log('  ✓', msg);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => Promise<T | undefined | false>, what: string, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn().catch(() => undefined);
    if (v) return v;
    await sleep(300);
  }
  throw new Error('timeout waiting for ' + what);
}
const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(BASE + path, {
    method,
    headers: { authorization: `Bearer ${tokenFor(path)}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j: any = await r.json();
  if (!r.ok) throw new Error(`${method} ${path} → ${r.status} ${JSON.stringify(j)}`);
  return j;
};
let rpc = 0;
const mcpCall = async (url: string, token: string, name: string, args: Record<string, unknown> = {}) => {
  const r = await fetch(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpc, method: 'tools/call', params: { name, arguments: args } }),
  });
  if (r.status !== 200) return { status: r.status, text: '', isError: true };
  const j: any = await r.json();
  return { status: 200, text: j.result?.content?.[0]?.text ?? JSON.stringify(j.error), isError: !!(j.error || j.result?.isError) };
};

const host = new MediaMcpHost();
let runner: Runner | null = null;
try {
  await until(() => fetch(`${BASE}/api/health`).then((r) => r.ok), 'hub');

  // ---- settings
  await api('PUT', '/api/settings/elevenlabs', { enabled: true, apiKey: KEY, baseUrl: MOCK_URL, voiceId: 'voice_anna', voiceName: 'Anna', maxCharsPerRequest: 200 });
  const st = await api('GET', '/api/settings');
  assert(st.settings.elevenlabs.hasApiKey && st.settings.elevenlabs.apiKey === undefined, 'API key stored and masked in UI settings');
  const test = await api('POST', '/api/settings/elevenlabs/test');
  assert(test.subscription.tier === 'creator' && test.subscription.characterLimit === 100000, 'key test returns subscription quota');
  const voices = await api('GET', '/api/elevenlabs/voices');
  assert(voices[0].voiceId === 'voice_anna', 'voices listed through the hub');

  // ---- local media MCP server
  const { project } = await api('POST', '/api/projects', { name: 'Media', goal: 'audio' });
  const cwd = mkdtempSync(join(tmpdir(), 'media-wt-'));
  const el = (await api('GET', '/api/runner/settings')).elevenlabs;
  await host.start();
  const session = host.open({
    projectId: project.id,
    agent: 'claude',
    cwd,
    settings: el,
    upload: (m) =>
      api('POST', '/api/runner/media', { projectId: project.id, agent: 'claude', kind: m.kind, path: m.path, prompt: m.prompt, voice: m.voice, mime: m.mime, chars: m.chars, dataBase64: m.data.toString('base64') }),
  });

  const unauth = await mcpCall(host.url, 'wrong', 'elevenlabs_list_voices');
  assert(unauth.status === 401, 'media MCP rejects unknown tokens');
  assert((await mcpCall(host.url, session.token, 'elevenlabs_list_voices')).text.includes('voice_anna — Anna'), 'list_voices tool');

  const tts = await mcpCall(host.url, session.token, 'elevenlabs_text_to_speech', { text: 'Привет! Это тест озвучки.', path: 'audio/intro', language_code: 'ru', speed: 1.1 });
  assert(!tts.isError && tts.text.includes('audio/intro.mp3'), 'text_to_speech saved with forced .mp3 extension');
  assert(readFileSync(join(cwd, 'audio', 'intro.mp3')).equals(FAKE_MP3), 'audio bytes written into the worktree');
  const ttsCall = calls.find((c) => c.path.startsWith('/v1/text-to-speech/voice_anna'));
  assert(
    ttsCall && ttsCall.path.includes('output_format=mp3_44100_128') && ttsCall.body.model_id === 'eleven_multilingual_v2' && ttsCall.body.language_code === 'ru' && ttsCall.body.voice_settings.speed === 1.1,
    'ElevenLabs request: default voice, model, format, language, voice settings',
  );

  const sfx = await mcpCall(host.url, session.token, 'elevenlabs_sound_effect', { prompt: 'soft whoosh', path: 'audio/whoosh.mp3', duration_seconds: 2 });
  assert(!sfx.isError && existsSync(join(cwd, 'audio', 'whoosh.mp3')), 'sound_effect saved');
  assert(calls.find((c) => c.path.startsWith('/v1/sound-generation'))?.body.duration_seconds === 2, 'sound-generation request has duration');

  const escape = await mcpCall(host.url, session.token, 'elevenlabs_text_to_speech', { text: 'x', path: '../evil.mp3' });
  assert(escape.isError && /inside the repository/.test(escape.text), 'path traversal rejected');
  const gitPath = await mcpCall(host.url, session.token, 'elevenlabs_text_to_speech', { text: 'x', path: '.git/hooks/x.mp3' });
  assert(gitPath.isError, 'writing into .git rejected');
  const tooLong = await mcpCall(host.url, session.token, 'elevenlabs_text_to_speech', { text: 'a'.repeat(201), path: 'a.mp3' });
  assert(tooLong.isError && tooLong.text.includes('limit is 200'), 'per-request character limit enforced');

  // ---- hub media + chat player
  const state = await until(async () => {
    const s = await api('GET', `/api/projects/${project.id}`);
    return s.media.length === 2 && s;
  }, 'media on hub');
  const speech = state.media.find((m: any) => m.kind === 'speech');
  assert(speech.path === 'audio/intro.mp3' && speech.chars === 'Привет! Это тест озвучки.'.length && speech.voice === 'Anna', 'media metadata stored');
  assert(state.messages.some((m: any) => m.mediaId === speech.id && m.from === 'claude'), 'chat message carries the player');
  const file = await fetch(`${BASE}/media/${speech.id}`, { headers: { authorization: `Bearer ${ADMIN}` } });
  assert(file.status === 200 && file.headers.get('content-type') === 'audio/mpeg' && Buffer.from(await file.arrayBuffer()).equals(FAKE_MP3), 'audio served for playback');
  assert((await fetch(`${BASE}/media/${speech.id}`)).status === 401, 'audio requires the token');

  session.close();
  assert((await mcpCall(host.url, session.token, 'elevenlabs_list_voices')).status === 401, 'token revoked after the turn');

  // ---- CLI wiring
  const base = {
    project: { ...project, autonomy: 'review' },
    team: [],
    cwd,
    repoGitDir: cwd,
    mcpUrl: 'http://hub/mcp',
    reasons: ['x'],
    notes: [],
    settings: DEFAULT_PROVIDER_SETTINGS,
    media: { url: host.url, token: 'med_x', voice: 'Anna', maxChars: 200, ext: 'mp3' },
  } as any;
  const c = buildInvocation({ ...base, agent: { name: 'claude', provider: 'claude', role: 'executor', token: 't', model: null } });
  assert(c.args.join(' ').includes('"media"') && c.args.includes('mcp__media') && c.env.AGENT_HUB_MEDIA_TOKEN === 'med_x' && c.stdin.includes('elevenlabs_text_to_speech'), 'claude gets media MCP, permission and prompt');
  const x = buildInvocation({ ...base, agent: { name: 'gpt', provider: 'codex', role: 'executor', token: 't', model: null } });
  assert(x.args.some((a) => a.startsWith('mcp_servers.media.url=')) && x.args.includes('mcp_servers.media.default_tools_approval_mode="approve"'), 'codex gets media MCP pre-approved');
  const arch = buildInvocation({ ...base, media: undefined, audioAvailable: true, agent: { name: 'gpt', provider: 'codex', role: 'architect', token: 't', model: null } });
  assert(!arch.args.some((a) => a.includes('mcp_servers.media')) && arch.stdin.includes('executor can generate speech'), 'architect only learns the capability');

  // ---- media deleted with project
  await api('DELETE', `/api/projects/${project.id}`);
  assert(!existsSync(join(dir, 'media', project.id)), 'project media files removed with the project');

  if (LIVE) {
    console.log('\n  live: real claude executor generating audio…');
    runner = new Runner({ hubUrl: BASE, token: RUNNER_TOKEN, workspace: join(dir, 'ws'), log: (m) => console.log('    [runner]', m) });
    await runner.start();
    const { project: live } = await api('POST', '/api/projects', { name: 'Live audio', goal: 'audio demo', autonomy: 'auto', maxRuns: 3 });
    await until(async () => (await api('GET', `/api/projects/${live.id}`)).project.repoPath, 'repo');
    await api('POST', `/api/projects/${live.id}/tasks`, {
      title: 'Voice greeting',
      description: 'Write a one-sentence Russian greeting for a podcast into script.txt, then generate audio/greeting.mp3 from exactly that text with the default voice. Commit both files.',
    });
    await api('PATCH', `/api/projects/${live.id}`, { status: 'running' });
    const s = await until(
      async () => {
        const s = await api('GET', `/api/projects/${live.id}`);
        return s.media.length > 0 && s.agents.every((a: any) => a.state !== 'running') && s;
      },
      'agent-generated media',
      8 * 60_000,
    );
    await api('PATCH', `/api/projects/${live.id}`, { status: 'paused' });
    const m = s.media[0];
    console.log('    media:', m.path, JSON.stringify(m.prompt));
    assert(m.path.endsWith('.mp3') && m.chars > 0, 'live agent generated speech through the media MCP');
  }

  console.log('\nMEDIA FLOW OK');
} catch (e) {
  console.error('\nMEDIA FLOW FAILED:', e);
  process.exitCode = 1;
} finally {
  runner?.stop();
  host.stop();
  hub.kill();
  mock.close();
  setTimeout(() => process.exit(), 300);
}
