// Classification of failed agent turns from the official CLIs' output. Used by the runner; the hub decides
// what to do (retry with backoff, pause until the limit resets, pause until the user logs in again, …).

/** Why an agent turn failed. */
/** model: the chosen / default model is not included in the plan (e.g. needs paid usage credits). */
export type FailureKind = 'cli_limit' | 'cli_auth' | 'model' | 'network' | 'disk' | 'timeout' | 'crash';

export interface TurnFailure {
  kind: FailureKind;
  detail: string;
  /** Seconds until the provider limit resets, when the CLI says so. */
  retryAfterSec?: number;
}

const DISK = /ENOSPC|no space left on device|disk (is )?full|not enough space on the disk/i;
const AUTH =
  /not logged in|please (run )?\/?login|log ?in again|run `?(codex|claude) login|authentication (failed|required|error)|\bunauthori[sz]ed\b|\b401\b|invalid (api[ _-]?key|x-api-key|token|bearer)|(token|session|credentials?) (has )?expired|oauth[^\n]*expired|refresh token/i;
const LIMIT =
  /rate[ _-]?limit|usage limit|quota|too many requests|\b429\b|limit (reached|exceeded)|you'?ve hit your (usage )?limit|credit balance is too low|out of credits|insufficient[_ ]quota/i;
const NET =
  /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|network (error|is unreachable)|fetch failed|socket hang up|getaddrinfo|stream (disconnected|error)|connection (reset|refused|closed)/i;

/**
 * The CLIs print JSON event streams. Normal events contain words like "usage", "rate_limit", "limit" (token
 * counters, informational rate-limit events), so JSON lines are never matched as a whole: only real error
 * messages are taken from them — Claude's failed "result" text, a REJECTED rate-limit event (with its reset
 * time), Codex "error" / "turn.failed" messages. Plain text lines (stderr) are kept as they are.
 */
export function errorText(output: string): string {
  const out: string[] = [];
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (!line.startsWith('{')) {
      out.push(line);
      continue;
    }
    let e: any;
    try {
      e = JSON.parse(line);
    } catch {
      out.push(line);
      continue;
    }
    const creditsRequired = e.api_error === 'model_requires_usage_credits' || e.api_error_code === 'credits_required' || e.rate_limit_info?.errorCode === 'credits_required';
    if (e.type === 'result' && e.is_error) {
      const msg = [typeof e.result === 'string' ? e.result : '', ...(Array.isArray(e.errors) ? e.errors.map(String) : [])].filter(Boolean).join(' ');
      out.push(`${creditsRequired ? 'MODEL_UNAVAILABLE: ' : ''}${msg || `Claude Code: ${e.subtype ?? 'error'}`}`);
    } else if (e.type === 'rate_limit_event' && e.rate_limit_info?.status === 'rejected' && creditsRequired) {
      out.push('MODEL_UNAVAILABLE: the model requires usage credits');
    } else if (e.type === 'rate_limit_event' && e.rate_limit_info?.status === 'rejected') {
      const at = Number(e.rate_limit_info.resetsAt);
      out.push(`usage limit reached${at ? `|${Math.floor(at > 1e12 ? at / 1000 : at)}` : ''} (${e.rate_limit_info.rateLimitType ?? 'limit'})`);
    } else if (e.type === 'error' || e.type === 'turn.failed') {
      out.push(String(e.message ?? e.error?.message ?? 'error'));
    }
  }
  return out.join('\n');
}

/** Classify a failed CLI turn from the tail of its output. */
export function classifyFailure(output: string, opts: { timedOut?: boolean; exitCode?: number | null } = {}): TurnFailure {
  const text = errorText(output.slice(-20000)).slice(-6000);
  const line = (re: RegExp) =>
    (
      text
        .split(/\r?\n/)
        .reverse()
        .find((l) => re.test(l)) ?? ''
    )
      .trim()
      .slice(0, 300);
  if (DISK.test(text)) return { kind: 'disk', detail: line(DISK) };
  if (opts.timedOut) return { kind: 'timeout', detail: 'turn timed out' };
  if (AUTH.test(text)) return { kind: 'cli_auth', detail: line(AUTH) };
  // Not a limit that resets: the model is not part of the plan — waiting would not help.
  const MODEL = /MODEL_UNAVAILABLE|requires usage credits|model_requires_usage_credits|not available (on|in) your (plan|subscription)|do(es)? not have access to (the )?model|model_not_found|unsupported model/i;
  if (MODEL.test(text)) return { kind: 'model', detail: line(MODEL).replace(/^MODEL_UNAVAILABLE:\s*/, '') };
  if (LIMIT.test(text)) {
    let retryAfterSec: number | undefined;
    const epoch = /usage limit reached\|(\d{10})/i.exec(text);
    const rel = /(?:try again|retry|resets?)\s+(?:in|after)\s+(\d+(?:\.\d+)?)\s*(s|sec|seconds?|m|min|minutes?|h|hours?)\b/i.exec(text);
    if (epoch) retryAfterSec = Math.max(60, Number(epoch[1]) - Math.floor(Date.now() / 1000));
    else if (rel) retryAfterSec = Math.round(Number(rel[1]) * (/^h/i.test(rel[2]) ? 3600 : /^m/i.test(rel[2]) ? 60 : 1));
    return { kind: 'cli_limit', detail: line(LIMIT), retryAfterSec };
  }
  if (NET.test(text)) return { kind: 'network', detail: line(NET) };
  return { kind: 'crash', detail: line(/error|fatal|panic|exception/i) || `exit code ${opts.exitCode ?? '?'}` };
}
