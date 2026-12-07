// Local MCP server (127.0.0.1, random port) that gives agents media tools — ElevenLabs text-to-speech
// and sound effects. It runs inside the runner so generated files land directly in the agent's
// worktree (and get committed with the code); a copy is uploaded to the hub for playback in the UI.
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { audioFormatInfo, type ElevenLabsSettings } from '@agent-hub/shared';
import { ElevenLabs } from '@agent-hub/shared/elevenlabs';

export interface MediaSession {
  projectId: string;
  agent: string;
  /** Agent working directory; files may only be written inside it. */
  cwd: string;
  settings: ElevenLabsSettings;
  upload: (m: { kind: 'speech' | 'sfx'; path: string; prompt: string; voice: string; mime: string; chars: number; data: Buffer }) => Promise<void>;
}

const text = (s: string) => ({ content: [{ type: 'text' as const, text: s }] });
const fail = (s: string) => ({ ...text(`Error: ${s}`), isError: true });

/** Resolve a user-supplied path inside cwd, forcing the right extension. Throws on escape attempts. */
export function safeOutputPath(cwd: string, wanted: string, ext: string): { abs: string; rel: string } {
  if (!wanted.trim()) throw new Error('path is required');
  if (isAbsolute(wanted)) throw new Error('path must be relative to the repository root');
  let rel = wanted.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!new RegExp(`\\.${ext}$`, 'i').test(rel)) rel = rel.replace(/\.(mp3|wav|ogg|opus)$/i, '') + `.${ext}`;
  const abs = resolve(cwd, rel);
  const back = relative(cwd, abs);
  if (back.startsWith('..') || isAbsolute(back) || back.split(sep).includes('.git')) throw new Error('path must stay inside the repository (and outside .git)');
  return { abs, rel: back.split(sep).join('/') };
}

const approxSeconds = (bytes: number, format: string) => {
  const kbps = Number(format.split('_')[2]);
  return format.startsWith('mp3') && kbps ? Math.round((bytes * 8) / (kbps * 1000)) : null;
};

function buildServer(s: MediaSession): McpServer {
  const server = new McpServer({ name: 'agent-hub-media', version: '0.1.0' });
  const el = s.settings;
  const client = () => new ElevenLabs(el);
  const fmt = audioFormatInfo(el.outputFormat);

  server.registerTool(
    'elevenlabs_list_voices',
    { description: 'List ElevenLabs voices available to this account (id, name, labels such as accent/gender/age).' },
    async () => {
      try {
        const voices = await client().voices();
        return text(
          voices.map((v) => `${v.voiceId} — ${v.name} (${v.category}${Object.keys(v.labels).length ? '; ' + Object.entries(v.labels).map(([k, x]) => `${k}: ${x}`).join(', ') : ''})`).join('\n') ||
            'No voices.',
        );
      } catch (e) {
        return fail((e as Error).message);
      }
    },
  );

  server.registerTool(
    'elevenlabs_text_to_speech',
    {
      description:
        `Generate a spoken audio file from text with ElevenLabs and save it into the repository. ` +
        `Write the final script first; at most ${el.maxCharsPerRequest} characters per call — split longer scripts into numbered parts. ` +
        `Default voice: ${el.voiceName || el.voiceId || '(not set — pass voice_id; see elevenlabs_list_voices)'}, model ${el.modelId}, format ${el.outputFormat} (.${fmt.ext}). ` +
        `Every character is billed — do not regenerate without a reason.`,
      inputSchema: {
        text: z.string().min(1).describe('Exact text to speak. Punctuation controls pacing.'),
        path: z.string().min(1).describe(`Output path relative to the repo root, e.g. audio/intro.${fmt.ext}`),
        voice_id: z.string().optional().describe('Voice id; defaults to the configured voice.'),
        model_id: z.string().optional(),
        language_code: z.string().optional().describe('ISO 639-1, e.g. "ru", "en" (optional)'),
        stability: z.number().min(0).max(1).optional(),
        similarity_boost: z.number().min(0).max(1).optional(),
        style: z.number().min(0).max(1).optional(),
        speed: z.number().min(0.7).max(1.2).optional(),
      },
    },
    async (a) => {
      try {
        if (a.text.length > el.maxCharsPerRequest) return fail(`text is ${a.text.length} chars; limit is ${el.maxCharsPerRequest}. Split it into parts.`);
        const voiceId = a.voice_id || el.voiceId;
        if (!voiceId) return fail('no voice configured — pass voice_id (see elevenlabs_list_voices)');
        const out = safeOutputPath(s.cwd, a.path, fmt.ext);
        const voiceSettings = Object.fromEntries(
          Object.entries({ stability: a.stability, similarity_boost: a.similarity_boost, style: a.style, speed: a.speed }).filter(([, v]) => v !== undefined),
        );
        const audio = await client().textToSpeech({
          text: a.text,
          voiceId,
          modelId: a.model_id || el.modelId,
          outputFormat: el.outputFormat,
          languageCode: a.language_code,
          voiceSettings,
        });
        await mkdir(dirname(out.abs), { recursive: true });
        await writeFile(out.abs, audio);
        const voice = voiceId === el.voiceId && el.voiceName ? el.voiceName : voiceId;
        await s.upload({ kind: 'speech', path: out.rel, prompt: a.text, voice, mime: fmt.mime, chars: a.text.length, data: audio }).catch(() => {});
        const secs = approxSeconds(audio.length, el.outputFormat);
        return text(`Saved ${out.rel} (${(audio.length / 1024).toFixed(0)} KB${secs ? `, ~${secs}s` : ''}, ${a.text.length} chars billed). Commit it with your other changes.`);
      } catch (e) {
        return fail((e as Error).message);
      }
    },
  );

  server.registerTool(
    'elevenlabs_sound_effect',
    {
      description: `Generate a sound effect / ambience / short musical sting from a text prompt with ElevenLabs and save it into the repository (.${fmt.ext}).`,
      inputSchema: {
        prompt: z.string().min(1).max(1000).describe('What it should sound like, e.g. "soft whoosh transition, airy"'),
        path: z.string().min(1).describe(`Output path relative to the repo root, e.g. audio/whoosh.${fmt.ext}`),
        duration_seconds: z.number().min(0.5).max(30).optional(),
        prompt_influence: z.number().min(0).max(1).optional(),
        loop: z.boolean().optional(),
      },
    },
    async (a) => {
      try {
        const out = safeOutputPath(s.cwd, a.path, fmt.ext);
        const audio = await client().soundEffect({
          prompt: a.prompt,
          durationSeconds: a.duration_seconds,
          promptInfluence: a.prompt_influence,
          loop: a.loop,
          outputFormat: el.outputFormat,
        });
        await mkdir(dirname(out.abs), { recursive: true });
        await writeFile(out.abs, audio);
        await s.upload({ kind: 'sfx', path: out.rel, prompt: a.prompt, voice: '', mime: fmt.mime, chars: 0, data: audio }).catch(() => {});
        return text(`Saved ${out.rel} (${(audio.length / 1024).toFixed(0)} KB). Commit it with your other changes.`);
      } catch (e) {
        return fail((e as Error).message);
      }
    },
  );

  return server;
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 2 * 1024 * 1024) throw new Error('request too large');
    chunks.push(c as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

/** One local server per runner; each agent turn gets its own bearer token bound to its session. */
export class MediaMcpHost {
  private server: Server | null = null;
  private port = 0;
  private sessions = new Map<string, MediaSession>();

  async start(): Promise<void> {
    if (this.server) return;
    this.server = createServer(async (req, res) => {
      try {
        if (req.url?.split('?')[0] !== '/mcp') return void res.writeHead(404).end();
        if (req.method !== 'POST') return void res.writeHead(405, { allow: 'POST' }).end();
        const auth = req.headers.authorization ?? '';
        const session = this.sessions.get(auth.startsWith('Bearer ') ? auth.slice(7) : '');
        if (!session) return void res.writeHead(401).end();
        const body = await readJson(req);
        const mcp = buildServer(session);
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        res.on('close', () => {
          void transport.close();
          void mcp.close();
        });
        await mcp.connect(transport);
        await transport.handleRequest(req, res, body);
      } catch (e) {
        if (!res.headersSent) res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: (e as Error).message }, id: null }));
      }
    });
    await new Promise<void>((ok) => this.server!.listen(0, '127.0.0.1', ok));
    this.port = (this.server.address() as { port: number }).port;
  }

  get url() {
    return `http://127.0.0.1:${this.port}/mcp`;
  }

  /** Register a session for one agent turn. Returns its token and a disposer. */
  open(session: MediaSession): { token: string; close: () => void } {
    const token = `med_${randomBytes(24).toString('hex')}`;
    this.sessions.set(token, session);
    return { token, close: () => this.sessions.delete(token) };
  }

  stop() {
    this.server?.close();
    this.server = null;
    this.sessions.clear();
  }
}
