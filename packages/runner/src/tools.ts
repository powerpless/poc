// Production tools on the runner: a local queue with resource limits; every process is started without a
// shell (argv entries, never interpolated), inside the project directory, with a minimal environment,
// a timeout, and process-tree kill on cancel. State lives on the hub, so restarts are reconciled there.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createWriteStream, existsSync, type WriteStream } from 'node:fs';
import { lstat, mkdir, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { audioFormatInfo, DEFAULT_TOOL_LIMITS, type ProductionTool, type Settings, type ToolExecution, type ToolExecutionStatus, type ToolLimits } from '@agent-hub/shared';
import { ElevenLabs } from '@agent-hub/shared/elevenlabs';

export interface ToolHost {
  api<T = any>(method: string, path: string, body?: unknown): Promise<T>;
  /** Project working directory (created / checked by the runner). */
  workdir(projectId: string): Promise<string>;
  settings(): Promise<Settings>;
  log(msg: string): void;
  /** Values that must never appear in logs sent to the hub. */
  secrets(): string[];
  /** Critical disk space / project quota → reason (tools wait in the queue), else null. */
  diskProblem?(): Promise<string | null>;
}

interface Running {
  exec: ToolExecution;
  cls: { gpu: boolean; heavy: boolean };
  child: ChildProcess | null;
  stopReason: 'cancelled' | 'timeout' | 'shutdown' | null;
  abort: AbortController;
}

const RESULT_CAP = 64 * 1024;
const TOOL_TERMINAL: ToolExecutionStatus[] = ['COMPLETED', 'FAILED', 'CANCELLED', 'INTERRUPTED'];

/** Path inside root after resolving symlinks of the existing part (refuses escapes and service dirs). */
async function inside(root: string, rel: string, what: string): Promise<string> {
  const abs = resolve(root, rel);
  const back = relative(root, abs);
  if (back.startsWith('..') || isAbsolute(back)) throw new Error(`${what}: путь выходит за пределы рабочей папки проекта`);
  const top = back.split(sep)[0];
  if (top === '.git' || top === '.agent-hub') throw new Error(`${what}: служебные папки недоступны`);
  // Resolve the deepest existing ancestor through symlinks.
  let probe = abs;
  while (!existsSync(probe)) probe = dirname(probe);
  const realRoot = await realpath(root);
  const realProbe = await realpath(probe);
  const rb = relative(realRoot, realProbe);
  if (rb.startsWith('..') || isAbsolute(rb)) throw new Error(`${what}: путь (через ссылку) выходит за пределы рабочей папки проекта`);
  return abs;
}

/** Minimal environment: no hub tokens, provider keys or other secrets of the runner process. */
function toolEnv(): NodeJS.ProcessEnv {
  const keep = ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'windir', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'LANG', 'LC_ALL', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'ComSpec'];
  const env: NodeJS.ProcessEnv = {};
  for (const k of keep) if (process.env[k] !== undefined) env[k] = process.env[k];
  env.PYTHONIOENCODING = 'utf-8';
  env.PYTHONUNBUFFERED = '1';
  return env;
}

export function killTree(child: ChildProcess) {
  if (!child.pid || child.exitCode !== null) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  else {
    try {
      process.kill(-child.pid, 'SIGKILL'); // process group (spawned detached)
    } catch {
      child.kill('SIGKILL');
    }
  }
}

/** Is the executable available (absolute path, or found on PATH with PATHEXT)? */
export function findCommand(command: string): string | null {
  if (!command) return null;
  if (isAbsolute(command) || /[\\/]/.test(command)) return existsSync(command) ? command : null;
  const exts = process.platform === 'win32' ? (process.env.PATHEXT ?? '.EXE;.COM').split(';').filter((e) => /^\.(exe|com)$/i.test(e)) : [''];
  for (const dir of (process.env.PATH ?? process.env.Path ?? '').split(delimiter).filter(Boolean)) {
    for (const ext of process.platform === 'win32' ? ['', ...exts] : exts) {
      const p = join(dir, command + ext);
      if (existsSync(p) && (process.platform !== 'win32' || /\.(exe|com)$/i.test(p))) return p;
    }
  }
  return null;
}

/** Expand the argument template (same rules as on the hub). Each entry is ONE argv element. */
function expandArgs(args: ProductionTool['args'], values: Record<string, string | number | boolean>): string[] {
  const sub = (s: string) => s.replace(/\{(\w+)\}/g, (_, n) => (values[n] === undefined ? '' : String(values[n])));
  const out: string[] = [];
  for (const a of args) {
    if (typeof a === 'string') {
      if (![...a.matchAll(/\{(\w+)\}/g)].some((m) => values[m[1]] === undefined)) out.push(sub(a));
    } else if (values[a.if] !== undefined && values[a.if] !== false) out.push(...a.args.map(sub));
  }
  return out;
}

export class ToolRunner {
  private queue: string[] = [];
  private known = new Map<string, ToolExecution>();
  private running = new Map<string, Running>();
  /** Finished locally, report not yet accepted by the hub (hub restart / network). */
  private pendingFinish = new Map<string, Record<string, unknown>>();
  private limits: ToolLimits = DEFAULT_TOOL_LIMITS;
  private stopped = false;
  private scheduling = false;

  constructor(private host: ToolHost) {}

  // ------------------------------------------------------------- events
  async dispatch(id: string) {
    if (this.running.has(id) || this.queue.includes(id) || this.pendingFinish.has(id)) return; // duplicate dispatch
    const e = await this.host.api<ToolExecution>('GET', `/api/runner/tool-executions/${id}`);
    if (e.status !== 'QUEUED' || e.awaitingApproval || e.cancelRequested) return;
    this.known.set(id, e);
    this.queue.push(id);
    void this.schedule();
  }

  cancel(id: string) {
    const qi = this.queue.indexOf(id);
    if (qi >= 0) this.queue.splice(qi, 1);
    const r = this.running.get(id);
    if (r) {
      r.stopReason = 'cancelled';
      r.abort.abort();
      if (r.child) killTree(r.child);
    }
  }

  /** After (re)connecting: report finished runs, mark lost runs INTERRUPTED, pick up the queue. */
  async reconcile() {
    for (const [id, body] of this.pendingFinish) await this.report(id, body);
    await this.refreshLimits().catch(() => {});
    const active = await this.host.api<ToolExecution[]>('GET', '/api/runner/tool-executions/active');
    for (const e of active) {
      if (e.status === 'RUNNING') {
        const r = this.running.get(e.id);
        if (!r && !this.pendingFinish.has(e.id)) {
          await this.report(e.id, { status: 'INTERRUPTED', error: 'выполнение прервано: runner был перезапущен или потерял процесс', exitCode: null, outputs: [] });
        } else if (r && e.cancelRequested) this.cancel(e.id);
      } else if (e.status === 'QUEUED' && !e.awaitingApproval && !e.cancelRequested) {
        await this.dispatch(e.id).catch(() => {});
      }
    }
  }

  async refreshLimits() {
    this.limits = { ...DEFAULT_TOOL_LIMITS, ...(await this.host.settings()).tools };
    void this.schedule();
  }

  /** Runner shutdown: stop children (they must not outlive the runner) and report INTERRUPTED. */
  stop() {
    this.stopped = true;
    for (const r of this.running.values()) {
      r.stopReason = 'shutdown';
      r.abort.abort();
      if (r.child) killTree(r.child);
    }
  }

  // ----------------------------------------------------------- scheduling
  private fits(cls: { gpu: boolean; heavy: boolean }) {
    const all = [...this.running.values()];
    if (all.length >= this.limits.maxParallel) return false;
    if (cls.gpu && all.filter((r) => r.cls.gpu).length >= this.limits.maxGpu) return false;
    if (cls.heavy && all.filter((r) => r.cls.heavy).length >= this.limits.maxHeavy) return false;
    return true;
  }

  private async schedule() {
    if (this.scheduling || this.stopped) return;
    this.scheduling = true;
    try {
      for (let i = 0; i < this.queue.length; ) {
        const id = this.queue[i];
        const e = this.known.get(id)!;
        const cls = e.tool.resources;
        if (!this.fits(cls)) {
          i++; // a lighter job further back may still fit
          continue;
        }
        this.queue.splice(i, 1);
        const r: Running = { exec: e, cls, child: null, stopReason: null, abort: new AbortController() };
        this.running.set(id, r);
        void this.execute(r).finally(() => {
          this.running.delete(id);
          if (!this.queue.includes(id)) this.known.delete(id);
          if (!this.diskNoted.has(id)) void this.schedule();
        });
      }
    } finally {
      this.scheduling = false;
    }
  }

  // ------------------------------------------------------------- execution
  private diskNoted = new Set<string>();

  private async execute(r: Running) {
    const e = r.exec;
    // Not enough disk space: keep the execution queued (no failure), re-check in 30 s.
    const disk = this.host.diskProblem ? await this.host.diskProblem().catch(() => null) : null;
    if (disk) {
      if (!this.diskNoted.has(e.id)) {
        this.diskNoted.add(e.id);
        await this.host.api('POST', `/api/runner/tool-executions/${e.id}/log`, { chunk: `⏸ ожидание: ${disk}` }).catch(() => {});
      }
      this.queue.unshift(e.id);
      this.known.set(e.id, e);
      setTimeout(() => void this.schedule(), Number(process.env.RUNNER_DISK_RECHECK_MS ?? 30_000));
      return;
    }
    this.diskNoted.delete(e.id);
    try {
      r.exec = await this.host.api<ToolExecution>('POST', `/api/runner/tool-executions/${e.id}/start`);
    } catch (err) {
      this.host.log(`tool ${e.id}: not started (${(err as Error).message})`);
      return;
    }
    this.host.log(`▶ tool ${e.toolId} ${e.id}`);
    const logger = this.makeLogger(e.id);
    let body: Record<string, unknown>;
    try {
      body = await this.runTool(r, logger);
    } catch (err) {
      body = { status: 'FAILED', error: this.redact((err as Error).message), exitCode: null, outputs: [] };
    }
    if (r.stopReason === 'cancelled') body = { ...body, status: 'CANCELLED', error: 'отменено' };
    if (r.stopReason === 'shutdown') body = { ...body, status: 'INTERRUPTED', error: 'runner остановлен во время выполнения' };
    await logger.flush();
    this.host.log(`■ tool ${e.toolId} ${e.id}: ${body.status}${body.error ? ` — ${body.error}` : ''}`);
    await this.report(e.id, body);
  }

  /** Report the end; keep retrying while the hub is unavailable (state survives a hub restart). */
  private async report(id: string, body: Record<string, unknown>) {
    this.pendingFinish.set(id, body);
    for (let attempt = 0; attempt < 1800; attempt++) {
      try {
        await this.host.api('POST', `/api/runner/tool-executions/${id}/finish`, body);
        this.pendingFinish.delete(id);
        return;
      } catch {
        if (this.stopped && attempt > 2) return; // reconcile on the next start handles it
        await new Promise((res) => setTimeout(res, 2000));
      }
    }
  }

  private redact(s: string): string {
    let out = s;
    for (const v of this.host.secrets()) if (v && v.length >= 6) out = out.split(v).join('***');
    return out;
  }

  private makeLogger(id: string) {
    let buf: string[] = [];
    let progress: number | null = null;
    let dirty = false;
    let inflight: Promise<unknown> = Promise.resolve();
    const flush = () => {
      if (!buf.length && !dirty) return inflight;
      const chunk = this.redact(buf.join('\n'));
      const p = progress;
      buf = [];
      dirty = false;
      inflight = inflight.then(() => this.host.api('POST', `/api/runner/tool-executions/${id}/log`, { chunk, progress: p }).catch(() => {}));
      return inflight;
    };
    const timer = setInterval(flush, 1000);
    return {
      line: (s: string) => {
        buf.push(s.length > 4000 ? s.slice(0, 4000) + '…' : s);
        if (buf.length > 500) buf.splice(0, buf.length - 500);
      },
      progress: (v: number) => {
        progress = Math.max(0, Math.min(1, v));
        dirty = true;
      },
      flush: async () => {
        clearInterval(timer);
        await flush();
      },
    };
  }

  private async runTool(r: Running, logger: ReturnType<ToolRunner['makeLogger']>): Promise<Record<string, unknown>> {
    const e = r.exec;
    const tool = e.tool;
    const wd = await this.host.workdir(e.projectId);
    // Resolve and check every path parameter inside the project directory.
    const values: Record<string, string | number | boolean> = {};
    const relValues: Record<string, string | number | boolean> = {};
    for (const p of tool.params) {
      const v = e.params[p.name];
      if (v === undefined) continue;
      relValues[p.name] = v;
      if (p.type === 'input_path') {
        const abs = await inside(wd, String(v), p.name);
        const st = await stat(abs).catch(() => null);
        if (!st || !st.isFile()) throw new Error(`${p.name}: файл ${v} не найден в рабочей папке проекта`);
        values[p.name] = abs;
      } else if (p.type === 'output_path') {
        const abs = await inside(wd, String(v), p.name);
        await mkdir(dirname(abs), { recursive: true });
        await inside(wd, String(v), p.name); // re-check after mkdir (symlinked parents)
        const ls = await lstat(abs).catch(() => null);
        if (ls?.isSymbolicLink()) throw new Error(`${p.name}: выходной файл не может быть символической ссылкой`);
        values[p.name] = abs;
      } else if (p.type === 'output_dir') {
        const abs = await inside(wd, String(v), p.name);
        await mkdir(abs, { recursive: true });
        await inside(wd, String(v), p.name);
        values[p.name] = abs;
      } else values[p.name] = v;
    }
    const cwd = await inside(wd, tool.cwd || '.', 'cwd');
    await mkdir(cwd, { recursive: true });

    if (tool.adapter === 'elevenlabs_tts') return this.runElevenLabs(r, values, relValues, logger);

    // FFmpeg adapter: duration of the input → progress and derived values (contact sheet tiling).
    if (tool.progress === 'ffmpeg' && typeof values.input === 'string') {
      const d = probeDuration(values.input);
      if (d) {
        values.__duration = d;
        if (typeof values.columns === 'number' && typeof values.rows === 'number') values.__tile_fps = Number(((values.columns * values.rows) / d).toFixed(6));
      }
      if (values.__tile_fps === undefined && typeof values.columns === 'number') values.__tile_fps = 0.2;
    }
    const args = expandArgs(tool.args, values);
    const command = findCommand(tool.command) ?? tool.command;
    logger.line(`$ ${tool.command} ${args.map((a) => (/[\s"]/.test(a) ? JSON.stringify(a) : a)).join(' ')}`);

    const stdoutFile: WriteStream | null = tool.stdoutTo && typeof values[tool.stdoutTo] === 'string' ? createWriteStream(values[tool.stdoutTo] as string) : null;
    let result = '';
    let stderrTail = '';
    const duration = typeof values.__duration === 'number' ? values.__duration : null;
    let notFound = false;
    const code: number | null = await new Promise((done) => {
      let child: ChildProcess;
      try {
        child = spawn(command, args, { cwd, env: toolEnv(), shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (err) {
        logger.line(`не удалось запустить: ${(err as Error).message}`);
        return done(-1);
      }
      r.child = child;
      if (r.stopReason) killTree(child);
      const timer = setTimeout(() => {
        r.stopReason = 'timeout';
        logger.line(`⏱ превышен таймаут ${tool.timeoutSec} с — процесс остановлен`);
        killTree(child);
      }, tool.timeoutSec * 1000);
      if (stdoutFile) child.stdout!.pipe(stdoutFile);
      else
        createInterface({ input: child.stdout! }).on('line', (line) => {
          if (tool.progress === 'ffmpeg') {
            const m = /^out_time_(?:us|ms)=(\d+)/.exec(line);
            if (m && duration) logger.progress(Number(m[1]) / 1e6 / duration);
            if (line === 'progress=end') logger.progress(1);
            return;
          }
          if (tool.progress === 'lines') {
            const m = /^PROGRESS\s+([\d.]+)\s*(%?)\s*$/i.exec(line.trim());
            if (m) return logger.progress(m[2] ? Number(m[1]) / 100 : Number(m[1]));
          }
          if (result.length < RESULT_CAP) result += line + '\n';
          logger.line(line);
        });
      createInterface({ input: child.stderr! }).on('line', (line) => {
        stderrTail = (stderrTail + line + '\n').slice(-4000);
        logger.line(line);
      });
      child.on('error', (err) => {
        logger.line(`не удалось запустить ${tool.command}: ${err.message}`);
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          notFound = true;
          void this.checkAvailability().catch(() => {}); // mark the tool unavailable right away
        }
      });
      child.on('close', (c) => {
        clearTimeout(timer);
        stdoutFile?.end();
        done(c);
      });
    });
    if (stdoutFile) await new Promise((res) => (stdoutFile.writableFinished ? res(null) : stdoutFile.on('finish', res)));

    if (r.stopReason === 'timeout') return { status: 'FAILED', exitCode: code, error: `превышен таймаут (${tool.timeoutSec} с)`, outputs: [], result: this.redact(result) };
    if (r.stopReason) return { status: 'CANCELLED', exitCode: code, outputs: [] };
    if (notFound) return { status: 'FAILED', exitCode: code, error: `инструмент недоступен: исполняемый файл "${tool.command}" не найден на runner’е`, outputs: [] };
    if (code !== 0) {
      const last = stderrTail.trim().split('\n').slice(-3).join(' | ');
      return { status: 'FAILED', exitCode: code, error: this.redact(`код завершения ${code}${last ? `: ${last}` : ''}`), outputs: [], result: this.redact(result) };
    }
    return this.collect(tool, wd, relValues, { result: this.redact(result), exitCode: 0 });
  }

  private async runElevenLabs(r: Running, values: Record<string, string | number | boolean>, relValues: Record<string, string | number | boolean>, logger: ReturnType<ToolRunner['makeLogger']>) {
    const e = r.exec;
    const el = (await this.host.settings()).elevenlabs;
    if (!el.enabled || !el.apiKey) throw new Error('ElevenLabs отключён в настройках');
    const fmt = audioFormatInfo(el.outputFormat);
    if (!String(values.output).toLowerCase().endsWith(`.${fmt.ext}`)) throw new Error(`output: расширение должно быть .${fmt.ext} (формат ${el.outputFormat} из настроек)`);
    const text = String(values.text);
    if (text.length > el.maxCharsPerRequest) throw new Error(`текст длиннее лимита из настроек (${el.maxCharsPerRequest})`);
    const voiceId = String(values.voice_id ?? el.voiceId ?? '');
    if (!voiceId) throw new Error('не задан голос: voice_id или голос по умолчанию в настройках');
    logger.line(`ElevenLabs TTS: ${text.length} символов, голос ${voiceId}, модель ${el.modelId}`);
    const timer = setTimeout(() => {
      r.stopReason = 'timeout';
      r.abort.abort();
    }, e.tool.timeoutSec * 1000);
    try {
      const audio = await Promise.race([
        new ElevenLabs(el).textToSpeech({ text, voiceId, modelId: el.modelId, outputFormat: el.outputFormat, languageCode: values.language_code ? String(values.language_code) : undefined }),
        new Promise<never>((_, rej) => r.abort.signal.addEventListener('abort', () => rej(new Error(r.stopReason === 'timeout' ? 'timeout' : 'cancelled')))),
      ]);
      await writeFile(String(values.output), audio);
    } catch (err) {
      if (r.stopReason === 'timeout') return { status: 'FAILED', error: `превышен таймаут (${e.tool.timeoutSec} с)`, outputs: [] };
      if (r.stopReason) return { status: 'CANCELLED', outputs: [] };
      throw err;
    } finally {
      clearTimeout(timer);
    }
    logger.progress(1);
    return this.collect(e.tool, await this.host.workdir(e.projectId), relValues, { exitCode: 0 });
  }

  /** Expected outputs (templates over relative params, "*" within one directory) — required ones must exist. */
  private async collect(tool: ProductionTool, wd: string, rel: Record<string, string | number | boolean>, base: Record<string, unknown>) {
    const outputs: { path: string; size: number }[] = [];
    const missing: string[] = [];
    for (const o of tool.outputs) {
      const refs = [...o.path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
      if (refs.some((n) => rel[n] === undefined)) {
        if (o.required) missing.push(o.path);
        continue;
      }
      const filled = o.path.replace(/\{(\w+)\}/g, (_, n) => String(rel[n]));
      const found: string[] = [];
      if (filled.includes('*')) {
        const dir = filled.slice(0, filled.lastIndexOf('/') + 1);
        const re = new RegExp('^' + filled.slice(dir.length).split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*') + '$');
        const absDir = await inside(wd, dir || '.', 'output');
        for (const f of (await readdir(absDir).catch(() => [] as string[])).sort()) if (re.test(f)) found.push(dir + f);
      } else found.push(filled);
      for (const f of found.slice(0, 2000)) {
        const abs = await inside(wd, f, 'output');
        const st = await stat(abs).catch(() => null);
        if (st?.isFile()) outputs.push({ path: f, size: st.size });
      }
      if (o.required && !found.some((f) => outputs.some((x) => x.path === f))) missing.push(filled);
    }
    if (missing.length) return { ...base, status: 'FAILED', error: `не созданы ожидаемые выходные файлы: ${missing.join(', ')}`, outputs };
    return { ...base, status: 'COMPLETED', outputs };
  }

  // ---------------------------------------------------------- availability
  async checkAvailability() {
    const tools = await this.host.api<ProductionTool[]>('GET', '/api/runner/production-tools');
    const settings = await this.host.settings();
    const report = tools.map((t) => {
      if (t.adapter === 'elevenlabs_tts') {
        const ok = settings.elevenlabs.enabled && !!settings.elevenlabs.apiKey;
        return { id: t.id, status: ok ? 'available' : 'unavailable', detail: ok ? 'ElevenLabs включён' : 'ElevenLabs отключён или нет API-ключа (Настройки)' };
      }
      const cmd = findCommand(t.command);
      if (!cmd) return { id: t.id, status: 'unavailable', detail: `исполняемый файл "${t.command}" не найден на runner’е` };
      const files = t.args.filter((a): a is string => typeof a === 'string' && !a.includes('{') && isAbsolute(a) && /\.\w+$/.test(a));
      const lost = files.filter((f) => !existsSync(f));
      if (lost.length) return { id: t.id, status: 'unavailable', detail: `не найден файл скрипта: ${lost.join(', ')}` };
      return { id: t.id, status: 'available', detail: cmd };
    });
    await this.host.api('POST', '/api/runner/tools/status', report);
  }

  /** For the runner heartbeat. */
  stats() {
    const all = [...this.running.values()];
    return { running: all.length, queued: this.queue.length, gpuRunning: all.filter((r) => r.cls.gpu).length };
  }

  isTerminal(s: ToolExecutionStatus) {
    return TOOL_TERMINAL.includes(s);
  }
}

/** Duration (s) of a media file via ffprobe, or null. */
function probeDuration(file: string): number | null {
  const ffprobe = findCommand('ffprobe');
  if (!ffprobe) return null;
  const r = spawnSync(ffprobe, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file], { windowsHide: true, encoding: 'utf8', timeout: 20_000 });
  const d = Number(String(r.stdout).trim());
  return Number.isFinite(d) && d > 0 ? d : null;
}
