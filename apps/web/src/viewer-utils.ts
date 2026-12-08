// Pure helpers of the artifact viewer (no DOM; unit-tested in scripts/viewer-flow.ts).

export type ViewKind = 'markdown' | 'text' | 'json' | 'image' | 'svg' | 'audio' | 'video' | 'pdf' | 'html' | 'none';

const ext = (path: string) => path.split('.').pop()?.toLowerCase() ?? '';

/** How a file is shown. Unknown / binary formats are offered for download only. */
export function viewKind(mime: string, path: string): ViewKind {
  const e = ext(path);
  if (mime === 'text/markdown' || e === 'md' || e === 'markdown') return 'markdown';
  if (mime === 'application/json' || e === 'json') return 'json';
  if (mime === 'image/svg+xml' || e === 'svg') return 'svg';
  if (['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif', 'image/bmp'].includes(mime)) return 'image';
  if (['audio/mpeg', 'audio/wav', 'audio/x-wav', 'audio/wave', 'audio/ogg', 'audio/mp4', 'audio/aac', 'audio/flac', 'audio/webm'].includes(mime)) return 'audio';
  if (['video/mp4', 'video/webm', 'video/ogg'].includes(mime)) return 'video';
  if (mime === 'application/pdf') return 'pdf';
  if (mime === 'text/html') return 'html';
  if (/^text\//.test(mime) || /^application\/(?:[\w.-]+\+)?(?:yaml|xml|toml|x-subrip|javascript)$/.test(mime)) return 'text';
  return 'none';
}

export const isTextKind = (k: ViewKind) => k === 'markdown' || k === 'text' || k === 'json' || k === 'html' || k === 'svg';

// ------------------------------------------------------------------ diff

export type DiffOp = { type: 'eq' | 'add' | 'del'; text: string; a?: number; b?: number };

/**
 * Line diff (LCS). Common prefix/suffix are trimmed first; very large middles fall back to
 * "all removed / all added" to keep the browser responsive.
 */
export function diffLines(oldText: string, newText: string, maxCells = 4_000_000): DiffOp[] {
  const A = oldText.replace(/\r\n/g, '\n').split('\n');
  const B = newText.replace(/\r\n/g, '\n').split('\n');
  let pre = 0;
  while (pre < A.length && pre < B.length && A[pre] === B[pre]) pre++;
  let suf = 0;
  while (suf < A.length - pre && suf < B.length - pre && A[A.length - 1 - suf] === B[B.length - 1 - suf]) suf++;
  const a = A.slice(pre, A.length - suf);
  const b = B.slice(pre, B.length - suf);
  const out: DiffOp[] = [];
  for (let i = 0; i < pre; i++) out.push({ type: 'eq', text: A[i], a: i + 1, b: i + 1 });
  const n = a.length;
  const m = b.length;
  if (n * m > maxCells) {
    a.forEach((t, i) => out.push({ type: 'del', text: t, a: pre + i + 1 }));
    b.forEach((t, j) => out.push({ type: 'add', text: t, b: pre + j + 1 }));
  } else {
    // lcs[i][j] = LCS length of a[i..], b[j..]
    const w = m + 1;
    const lcs = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--)
      for (let j = m - 1; j >= 0; j--) lcs[i * w + j] = a[i] === b[j] ? lcs[(i + 1) * w + j + 1] + 1 : Math.max(lcs[(i + 1) * w + j], lcs[i * w + j + 1]);
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && a[i] === b[j]) {
        out.push({ type: 'eq', text: a[i], a: pre + i + 1, b: pre + j + 1 });
        i++;
        j++;
      } else if (j < m && (i === n || lcs[i * w + j + 1] > lcs[(i + 1) * w + j])) {
        out.push({ type: 'add', text: b[j], b: pre + j + 1 });
        j++;
      } else {
        out.push({ type: 'del', text: a[i], a: pre + i + 1 });
        i++;
      }
    }
  }
  for (let k = 0; k < suf; k++) out.push({ type: 'eq', text: A[A.length - suf + k], a: A.length - suf + k + 1, b: B.length - suf + k + 1 });
  return out;
}

export const diffStats = (ops: DiffOp[]) => ({ added: ops.filter((o) => o.type === 'add').length, removed: ops.filter((o) => o.type === 'del').length });

// ------------------------------------------------------------------ JSON

export type JsonToken = { t: 'key' | 'string' | 'number' | 'bool' | 'null' | 'punct' | 'ws'; v: string };

/** Pretty-print JSON and split it into tokens for highlighting (rendered as text nodes, never HTML). */
export function jsonTokens(text: string): { tokens: JsonToken[]; error: string | null } {
  let pretty: string;
  try {
    pretty = JSON.stringify(JSON.parse(text), null, 2);
  } catch (e) {
    return { tokens: [{ t: 'ws', v: text }], error: (e as Error).message };
  }
  const tokens: JsonToken[] = [];
  const re = /("(?:\\.|[^"\\])*")(\s*:)?|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|\b(true|false)\b|\b(null)\b|([{}[\],:])|(\s+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(pretty))) {
    if (m[1]) {
      tokens.push({ t: m[2] ? 'key' : 'string', v: m[1] });
      if (m[2]) tokens.push({ t: 'punct', v: m[2] });
    } else if (m[3]) tokens.push({ t: 'number', v: m[3] });
    else if (m[4]) tokens.push({ t: 'bool', v: m[4] });
    else if (m[5]) tokens.push({ t: 'null', v: m[5] });
    else if (m[6]) tokens.push({ t: 'punct', v: m[6] });
    else tokens.push({ t: 'ws', v: m[7] });
  }
  return { tokens, error: null };
}

// ------------------------------------------------------------------ Markdown

/** DOMPurify settings for rendered Markdown: no scripts, frames, forms, styles or remote resources. */
export const MARKDOWN_PURIFY = {
  USE_PROFILES: { html: true },
  FORBID_TAGS: ['style', 'script', 'iframe', 'object', 'embed', 'form', 'input', 'button', 'textarea', 'select', 'link', 'meta', 'base', 'svg', 'math'],
  FORBID_ATTR: ['style', 'srcset', 'formaction', 'action'],
  ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto):|#|data:image\/(?:png|jpe?g|gif|webp);base64,)/i,
};

/** Remote images would leak the viewer's IP / allow tracking: only inline data: images are kept. */
export const isAllowedImageSrc = (src: string) => /^data:image\/(?:png|jpe?g|gif|webp);base64,/i.test(src);
