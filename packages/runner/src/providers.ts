import { resolveCli } from './cli-resolve.ts';
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModelOption, Provider, ProviderSettings, ProviderStatus } from '@agent-hub/shared';

/** CLI args + environment that implement a provider's connection settings. */
export interface Connection {
  args: string[];
  env: Record<string, string>;
  /** Env vars to remove from the inherited environment. */
  unset: string[];
}

const CODEX_KEY_ENV = 'AGENT_HUB_OPENAI_KEY';

export function codexConnection(s: ProviderSettings, model: string | null): Connection {
  const c: Connection = { args: [], env: {}, unset: [] };
  if (s.authMode === 'subscription') {
    // Ignore any custom provider from config.toml and use the ChatGPT login.
    c.args.push('-c', 'model_provider="openai"', '-c', 'forced_login_method="chatgpt"');
  } else if (s.authMode === 'api_key') {
    const base = s.baseUrl || 'https://api.openai.com/v1';
    c.args.push(
      '-c', 'model_providers.agenthub.name="Agent Hub"',
      '-c', `model_providers.agenthub.base_url=${JSON.stringify(base)}`,
      '-c', `model_providers.agenthub.env_key=${JSON.stringify(CODEX_KEY_ENV)}`,
      '-c', 'model_providers.agenthub.wire_api="responses"',
      '-c', 'model_provider="agenthub"',
    );
    if (s.apiKey) c.env[CODEX_KEY_ENV] = s.apiKey;
  }
  if (s.profile) c.args.push('-p', s.profile);
  const m = model || s.model;
  if (m) c.args.push('-m', m);
  if (s.effort) c.args.push('-c', `model_reasoning_effort=${JSON.stringify(s.effort === 'max' ? 'xhigh' : s.effort)}`);
  return c;
}

const ANTHROPIC_VARS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL'];

export function claudeConnection(s: ProviderSettings, model: string | null): Connection {
  const c: Connection = { args: [], env: {}, unset: [] };
  if (s.authMode === 'subscription') {
    // API-key env vars take precedence over the subscription login, so drop them.
    c.unset.push(...ANTHROPIC_VARS);
    if (s.oauthToken) c.env.CLAUDE_CODE_OAUTH_TOKEN = s.oauthToken;
  } else if (s.authMode === 'api_key') {
    c.unset.push('CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_AUTH_TOKEN');
    if (s.apiKey) c.env.ANTHROPIC_API_KEY = s.apiKey;
    if (s.baseUrl) c.env.ANTHROPIC_BASE_URL = s.baseUrl;
    else c.unset.push('ANTHROPIC_BASE_URL');
  }
  const m = model || s.model;
  if (m) c.args.push('--model', m);
  if (s.effort) c.args.push('--effort', s.effort === 'minimal' ? 'low' : s.effort);
  return c;
}

export function connectionFor(provider: Provider, s: ProviderSettings, model: string | null) {
  return provider === 'codex' ? codexConnection(s, model) : claudeConnection(s, model);
}

export function buildEnv(conn: Pick<Connection, 'env' | 'unset'>, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of conn.unset) {
    // Windows env keys are case-insensitive; delete every casing.
    for (const key of Object.keys(env)) if (key.toUpperCase() === k) delete env[key];
  }
  return { ...env, ...conn.env, ...extra };
}

// ------------------------------------------------------------------ status

function run(cmd: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs = 20_000): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const r = resolveCli(cmd);
    execFile(r.command, [...r.prefix, ...args], { env: { ...env, ...r.env }, timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? ((err as any).code === 'ENOENT' ? -1 : typeof (err as any).code === 'number' ? (err as any).code : 1) : 0;
      resolve({ code, out: `${stdout}${stderr}`.trim() });
    });
  });
}

/**
 * Native Windows: Codex enforces read-only / workspace-write with its own Windows sandbox, which is set up once
 * per machine by the CLI (`[windows] sandbox = "elevated" | "unelevated"` in config.toml). Without it every
 * command of a sandboxed agent is rejected ("blocked by policy" / "approval request failed").
 */
export function codexWindowsSandboxWarning(toml: string | null, platform: string = process.platform): string | undefined {
  if (platform !== 'win32') return undefined;
  let mode = toml?.match(/^\s*windows\.sandbox\s*=\s*"([^"]+)"/m)?.[1];
  let inWindows = false;
  for (const line of (toml ?? '').split(/\r?\n/)) {
    const header = line.match(/^\s*\[([^\]]+)\]\s*$/);
    if (header) {
      inWindows = header[1].trim() === 'windows';
      continue;
    }
    const m = inWindows && line.match(/^\s*sandbox\s*=\s*"([^"]+)"/);
    if (m) mode = m[1];
  }
  if (mode && mode !== 'none' && mode !== 'disabled') return undefined;
  return 'Windows-песочница Codex не настроена — команды агентов Codex будут отклоняться («blocked by policy» / «approval request failed»). Запустите на этом компьютере `codex` в терминале и согласитесь на настройку песочницы (нужно подтверждение администратора) — в %USERPROFILE%\\.codex\\config.toml появится [windows] sandbox = "elevated". Затем нажмите «Обновить статус».';
}

function codexConfigToml(): string | null {
  try {
    return readFileSync(join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'config.toml'), 'utf8');
  } catch {
    return null;
  }
}

function codexConfiguredProvider(): string | null {
  const home = process.env.CODEX_HOME || join(homedir(), '.codex');
  try {
    const toml = readFileSync(join(home, 'config.toml'), 'utf8');
    return toml.match(/^\s*model_provider\s*=\s*"([^"]+)"/m)?.[1] ?? null;
  } catch {
    return null;
  }
}

/** Full Claude model ids offered in addition to the aliases the CLI advertises. */
const CLAUDE_KNOWN_MODELS: ModelOption[] = [
  { id: 'claude-fable-5-2', label: 'Claude Fable 5.2' },
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' },
];

/**
 * Models selectable for an agent.
 * codex: the CLI's own catalog (`codex debug models`, entries with visibility "list").
 * claude: the CLI has no listing command — aliases parsed from `claude --help` plus known full ids.
 */
export async function listModels(provider: Provider, env: NodeJS.ProcessEnv): Promise<ModelOption[]> {
  if (provider === 'codex') {
    const r = await run('codex', ['debug', 'models'], env, 60_000);
    try {
      const models: any[] = JSON.parse(r.out).models ?? [];
      return models
        .filter((m) => m.slug && (m.visibility ?? 'list') === 'list')
        .sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99))
        .map((m) => ({ id: String(m.slug), label: String(m.display_name ?? m.slug), description: m.description ? String(m.description) : undefined }));
    } catch {
      return [];
    }
  }
  const help = await run('claude', ['--help'], env);
  const modelHelp = help.out.match(/--model <model>([\s\S]*?)(?:\n\s{2}-|\n\n)/)?.[1] ?? '';
  const aliases = [...modelHelp.matchAll(/'([a-z][a-z0-9-]*)'/g)].map((m) => m[1]);
  const fromHelp = [...new Set(aliases.length ? aliases : ['fable', 'opus', 'sonnet'])].map((a) => ({
    id: a,
    label: `${a} (псевдоним — последняя версия)`,
  }));
  return [...fromHelp, ...CLAUDE_KNOWN_MODELS];
}

export async function checkStatus(provider: Provider, s: ProviderSettings): Promise<ProviderStatus> {
  const conn = connectionFor(provider, s, null);
  const env = buildEnv(conn);
  const version = await run(provider, ['--version'], env);
  if (version.code === -1) {
    return { provider, installed: false, version: '', auth: `${provider} не найден в PATH`, loggedIn: false };
  }
  const base = { provider, installed: true, version: version.out.split('\n')[0] ?? '', models: await listModels(provider, env), warning: provider === 'codex' ? codexWindowsSandboxWarning(codexConfigToml()) : undefined };

  if (provider === 'codex') {
    const login = await run('codex', ['login', 'status'], env);
    const custom = codexConfiguredProvider();
    if (s.authMode === 'api_key') {
      return { ...base, auth: `API-ключ → ${s.baseUrl || 'api.openai.com'}${s.apiKey ? '' : ' (ключ не задан!)'}`, loggedIn: !!s.apiKey };
    }
    if (s.authMode === 'cli' && custom && custom !== 'openai') {
      return { ...base, auth: `Провайдер из config.toml: "${custom}" (${login.out || 'login status неизвестен'})`, loggedIn: null };
    }
    return { ...base, auth: login.out || 'нет ответа', loggedIn: login.code === 0 };
  }

  const st = await run('claude', ['auth', 'status'], env);
  try {
    const j = JSON.parse(st.out);
    const method = j.authMethod === 'api_key' ? `API-ключ (${j.apiKeySource ?? 'env'})` : j.authMethod === 'claude.ai' || j.subscriptionType ? `подписка${j.subscriptionType ? ` ${j.subscriptionType}` : ''}` : String(j.authMethod ?? '?');
    const url = conn.env.ANTHROPIC_BASE_URL ?? (conn.unset.includes('ANTHROPIC_BASE_URL') ? '' : process.env.ANTHROPIC_BASE_URL ?? '');
    return { ...base, auth: `${j.loggedIn ? 'вход выполнен' : 'не выполнен вход'} · ${method}${j.email ? ` · ${j.email}` : ''}${url ? ` → ${url}` : ''}`, loggedIn: !!j.loggedIn };
  } catch {
    return { ...base, auth: st.out || 'нет ответа', loggedIn: st.code === 0 };
  }
}

// ------------------------------------------------------- streaming commands

export interface Streamed {
  done: Promise<number>;
  kill: () => void;
}

function stream(cmd: string, args: string[], env: NodeJS.ProcessEnv, onOutput: (chunk: string) => void, opts: { stdin?: string; timeoutMs: number; cwd?: string }): Streamed {
  const r = resolveCli(cmd);
  const child = spawn(r.command, [...r.prefix, ...args], { env: { ...env, ...r.env }, windowsHide: true, cwd: opts.cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  const timer = setTimeout(() => child.kill(), opts.timeoutMs);
  const clean = (d: Buffer) => d.toString().replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
  child.stdout.on('data', (d) => onOutput(clean(d)));
  child.stderr.on('data', (d) => onOutput(clean(d)));
  child.stdin.end(opts.stdin ?? '');
  const done = new Promise<number>((resolve) => {
    child.on('error', (e) => {
      onOutput(`\n${e.message}\n`);
      resolve(-1);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve(code ?? 1);
    });
  });
  return { done, kill: () => child.kill() };
}

/** Send a trivial prompt through exactly the connection agents will use. */
export function testConnection(provider: Provider, s: ProviderSettings, onOutput: (c: string) => void): Streamed {
  const conn = connectionFor(provider, s, null);
  const env = buildEnv(conn);
  const cwd = join(tmpdir(), 'agent-hub-test');
  if (!existsSync(cwd)) mkdirSync(cwd, { recursive: true });
  const prompt = 'Reply with exactly the word OK and nothing else.';
  if (provider === 'codex') {
    return stream('codex', ['exec', '--skip-git-repo-check', '--ephemeral', '-s', 'read-only', ...conn.args, '-'], env, onOutput, { stdin: prompt, timeoutMs: 180_000, cwd });
  }
  return stream('claude', ['-p', '--strict-mcp-config', '--permission-mode', 'dontAsk', ...conn.args], env, onOutput, { stdin: prompt, timeoutMs: 180_000, cwd });
}

export function login(provider: Provider, s: ProviderSettings, onOutput: (c: string) => void, device = false): Streamed | string {
  if (s.authMode === 'api_key') return 'В режиме API-ключа вход не нужен — ключ передаётся при каждом запуске.';
  const env = buildEnv(connectionFor(provider, s, null));
  if (provider === 'codex') {
    if (device) {
      // Device flow prints a URL + code, so it also works for runners on a remote server.
      // Needs "device code authorization" enabled in ChatGPT security settings.
      const hint = (c: string) =>
        onOutput(
          /enable device code|включите вход по коду|device code authorization/i.test(c)
            ? `${c}\n→ Включите вход по коду устройства: ChatGPT → Настройки → Безопасность. Или используйте «Войти через браузер».\n`
            : c,
        );
      return stream('codex', ['login', '--device-auth'], env, hint, { timeoutMs: 15 * 60_000 });
    }
    // Browser flow: codex opens the sign-in page and receives the callback on localhost of the runner machine.
    onOutput('Открываю страницу входа ChatGPT в браузере на машине runner’а… Если окно не открылось — перейдите по ссылке ниже.\n');
    return stream('codex', ['login'], env, onOutput, { timeoutMs: 15 * 60_000 });
  }
  if (s.authMode === 'subscription' && s.oauthToken) return 'Используется токен из `claude setup-token` — отдельный вход не нужен.';
  return stream('claude', ['auth', 'login', '--claudeai'], env, onOutput, { timeoutMs: 15 * 60_000 });
}

export function logout(provider: Provider, onOutput: (c: string) => void): Streamed {
  return provider === 'codex'
    ? stream('codex', ['logout'], process.env, onOutput, { timeoutMs: 30_000 })
    : stream('claude', ['auth', 'logout'], process.env, onOutput, { timeoutMs: 30_000 });
}
