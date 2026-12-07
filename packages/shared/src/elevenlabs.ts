// Minimal ElevenLabs REST client (fetch-based, works in Node and browsers).
// Docs: https://elevenlabs.io/docs/api-reference
import type { ElevenLabsSettings } from './index.ts';

export interface Voice {
  voiceId: string;
  name: string;
  category: string;
  labels: Record<string, string>;
  previewUrl: string | null;
}

export interface Subscription {
  tier: string;
  characterCount: number;
  characterLimit: number;
  resetAt: string | null;
}

export class ElevenLabsError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

export class ElevenLabs {
  constructor(private s: Pick<ElevenLabsSettings, 'apiKey' | 'baseUrl'>, private timeoutMs = 5 * 60_000) {
    if (!s.apiKey) throw new ElevenLabsError('ElevenLabs API key is not configured', 400);
  }

  private async req(method: string, path: string, body?: unknown, query: Record<string, string> = {}): Promise<Response> {
    const url = new URL((this.s.baseUrl || 'https://api.elevenlabs.io').replace(/\/$/, '') + path);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
    const r = await fetch(url, {
      method,
      headers: { 'xi-api-key': this.s.apiKey!, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!r.ok) {
      let detail = '';
      try {
        const j: any = await r.json();
        const d = j.detail ?? j;
        detail = typeof d === 'string' ? d : Array.isArray(d) ? d.map((x: any) => x.msg ?? JSON.stringify(x)).join('; ') : d.message ?? JSON.stringify(d);
      } catch {
        detail = r.statusText;
      }
      throw new ElevenLabsError(`ElevenLabs ${r.status}: ${detail}`, r.status);
    }
    return r;
  }

  async subscription(): Promise<Subscription> {
    const j: any = await (await this.req('GET', '/v1/user/subscription')).json();
    return {
      tier: j.tier ?? '?',
      characterCount: j.character_count ?? 0,
      characterLimit: j.character_limit ?? 0,
      resetAt: j.next_character_count_reset_unix ? new Date(j.next_character_count_reset_unix * 1000).toISOString() : null,
    };
  }

  async voices(): Promise<Voice[]> {
    const j: any = await (await this.req('GET', '/v1/voices')).json();
    return (j.voices ?? []).map((v: any) => ({
      voiceId: v.voice_id,
      name: v.name,
      category: v.category ?? '',
      labels: v.labels ?? {},
      previewUrl: v.preview_url ?? null,
    }));
  }

  async textToSpeech(opts: {
    text: string;
    voiceId: string;
    modelId: string;
    outputFormat: string;
    languageCode?: string;
    voiceSettings?: { stability?: number; similarity_boost?: number; style?: number; speed?: number; use_speaker_boost?: boolean };
  }): Promise<Buffer> {
    const body: Record<string, unknown> = { text: opts.text, model_id: opts.modelId };
    if (opts.languageCode) body.language_code = opts.languageCode;
    if (opts.voiceSettings && Object.keys(opts.voiceSettings).length) body.voice_settings = opts.voiceSettings;
    const r = await this.req('POST', `/v1/text-to-speech/${encodeURIComponent(opts.voiceId)}`, body, { output_format: opts.outputFormat });
    return Buffer.from(await r.arrayBuffer());
  }

  async soundEffect(opts: { prompt: string; durationSeconds?: number; promptInfluence?: number; loop?: boolean; outputFormat: string }): Promise<Buffer> {
    const body: Record<string, unknown> = { text: opts.prompt };
    if (opts.durationSeconds !== undefined) body.duration_seconds = opts.durationSeconds;
    if (opts.promptInfluence !== undefined) body.prompt_influence = opts.promptInfluence;
    if (opts.loop) body.loop = true;
    const r = await this.req('POST', '/v1/sound-generation', body, { output_format: opts.outputFormat });
    return Buffer.from(await r.arrayBuffer());
  }
}
