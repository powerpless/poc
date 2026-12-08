// Classification of failed agent turns from the official CLIs' output. Used by the runner; the hub decides
// what to do (retry with backoff, pause until the limit resets, pause until the user logs in again, …).

/** Why an agent turn failed. */
export type FailureKind = 'cli_limit' | 'cli_auth' | 'network' | 'disk' | 'timeout' | 'crash';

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

/** Classify a failed CLI turn from the tail of its output. */
export function classifyFailure(output: string, opts: { timedOut?: boolean; exitCode?: number | null } = {}): TurnFailure {
  const text = output.slice(-6000);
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
