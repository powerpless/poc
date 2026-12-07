// Project profiles & knowledge base.
// Profiles hold reusable instructions; KB entries hold rules/decisions/references with immutable
// versions whose status moves DRAFT → ACTIVE → DEPRECATED. Agents only ever see ACTIVE versions,
// and only those of their own project's profile. Relevance selection is plain lexical scoring —
// no embeddings, no vector store.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  KB_CATEGORIES,
  KB_STATUSES,
  type AgentContextBundle,
  type HubEvent,
  type KbCategory,
  type KbEntry,
  type KbScope,
  type KbSource,
  type KbStatus,
  type KbVersion,
  type Profile,
  type ProfileFile,
  type Role,
} from '@agent-hub/shared';
import { HubError } from './store.ts';

type Row = Record<string, any>;
const now = () => new Date().toISOString();
const newId = (p: string) => `${p}_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
const json = <T>(v: unknown, fallback: T): T => {
  try {
    const x = JSON.parse(String(v ?? ''));
    return (x ?? fallback) as T;
  } catch {
    return fallback;
  }
};

const toProfile = (r: Row): Profile => ({
  id: r.id,
  name: r.name,
  description: r.description,
  generalInstructions: r.general_instructions,
  architectInstructions: r.architect_instructions,
  executorInstructions: r.executor_instructions,
  technicalStandards: r.technical_standards,
  qualityCriteria: r.quality_criteria,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const toVersion = (r: Row): KbVersion => ({
  id: r.id,
  entryId: r.entry_id,
  profileId: r.profile_id,
  version: r.version,
  title: r.title,
  body: r.body,
  category: r.category,
  scope: r.scope,
  tags: json<string[]>(r.tags, []),
  status: r.status,
  author: r.author,
  origin: r.origin,
  note: r.note,
  rationale: r.rationale,
  sources: json<KbSource[]>(r.sources, []),
  projectId: r.project_id ?? null,
  createdAt: r.created_at,
});

const toFile = (r: Row): ProfileFile => ({
  id: r.id,
  profileId: r.profile_id,
  entryId: r.entry_id ?? null,
  name: r.name,
  description: r.description,
  mime: r.mime,
  size: r.size,
  sha256: r.sha256,
  createdAt: r.created_at,
});

export const PROFILE_TEXT_FIELDS = ['name', 'description', 'generalInstructions', 'architectInstructions', 'executorInstructions', 'technicalStandards', 'qualityCriteria'] as const;
const PROFILE_COLS: Record<(typeof PROFILE_TEXT_FIELDS)[number], string> = {
  name: 'name',
  description: 'description',
  generalInstructions: 'general_instructions',
  architectInstructions: 'architect_instructions',
  executorInstructions: 'executor_instructions',
  technicalStandards: 'technical_standards',
  qualityCriteria: 'quality_criteria',
};

export interface EntryInput {
  title: string;
  body: string;
  category: KbCategory;
  scope?: KbScope;
  tags?: string[];
  status?: KbStatus;
  note?: string;
  rationale?: string;
  sources?: KbSource[];
  projectId?: string | null;
}

// ------------------------------------------------------------- relevance

/** Crude, language-agnostic tokens: words ≥3 letters, lowercased, prefix-stemmed (works for ru/en morphology). */
export function tokens(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []).map((w) => (w.length > 6 ? w.slice(0, 6) : w));
}

function scoreVersion(v: KbVersion, q: Set<string>): number {
  if (!q.size) return 0;
  let score = 0;
  const seen = new Set<string>();
  const add = (words: string[], weight: number) => {
    for (const w of words) {
      if (q.has(w) && !seen.has(w + weight)) {
        seen.add(w + weight);
        score += weight;
      }
    }
  };
  add(tokens(v.title), 3);
  add(v.tags.flatMap(tokens), 3);
  add(tokens(v.category.replace('_', ' ')), 1);
  add(tokens(v.body), 1);
  return score;
}

const inScope = (v: KbVersion, role: Role | null) => !role || v.scope === 'all' || v.scope === role;

// ---------------------------------------------------------------- import

/** Credential-looking strings are never exported (defence in depth: profiles should not contain secrets). */
const SECRET_RE =
  /(sk-(?:ant-)?[A-Za-z0-9_-]{16,}|sk_[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----)/g;
export function redactSecrets(s: string): { text: string; count: number } {
  let count = 0;
  const text = s.replace(SECRET_RE, () => {
    count++;
    return '[REDACTED]';
  });
  return { text, count };
}

const CATEGORY_ALIASES: Record<string, KbCategory> = {
  LESSON: 'LESSON_LEARNED',
  LESSONS: 'LESSON_LEARNED',
  LESSON_LEARNED: 'LESSON_LEARNED',
  RULE: 'TECHNICAL_RULE',
  TECH: 'TECHNICAL_RULE',
  QUALITY: 'QUALITY_RULE',
  REF: 'REFERENCE',
  GUIDE: 'GUIDELINE',
  DECISIONS: 'DECISION',
};
export function normalizeCategory(raw: string | undefined, fallback: KbCategory): KbCategory {
  if (!raw) return fallback;
  const k = raw.trim().toUpperCase().replace(/[\s-]+/g, '_');
  if ((KB_CATEGORIES as readonly string[]).includes(k)) return k as KbCategory;
  return CATEGORY_ALIASES[k] ?? fallback;
}

export interface ParsedEntry {
  title: string;
  body: string;
  category: KbCategory;
  status: KbStatus;
  scope: KbScope;
  tags: string[];
  /** Full version history when importing an Agent Hub export. */
  versions?: Omit<EntryInput, 'projectId'>[];
  alwaysInclude?: boolean;
}

/** Pull "Category: X", "Status: Y", "Tags: a, b", "Scope: …" lines (and a [CATEGORY] title tag) out of a section. */
function parseSection(titleRaw: string, bodyRaw: string, defCat: KbCategory, defStatus: KbStatus): ParsedEntry {
  let title = titleRaw.trim();
  let category: KbCategory = defCat;
  let status: KbStatus = defStatus;
  let scope: KbScope = 'all';
  let tags: string[] = [];
  const tag = title.match(/^\[([A-Za-z_ -]+)\]\s*|\s*\[([A-Za-z_ -]+)\]$/);
  if (tag) {
    category = normalizeCategory(tag[1] ?? tag[2], defCat);
    title = title.replace(tag[0], '').trim();
  }
  const lines: string[] = [];
  for (const line of bodyRaw.split(/\r?\n/)) {
    const m = line.match(/^\s*(category|категория|status|статус|tags|теги|scope|область)\s*:\s*(.+)$/i);
    if (!m) {
      lines.push(line);
      continue;
    }
    const key = m[1].toLowerCase();
    const val = m[2].trim();
    if (key === 'category' || key === 'категория') category = normalizeCategory(val, category);
    else if (key === 'status' || key === 'статус') {
      const s = val.toUpperCase();
      if ((KB_STATUSES as readonly string[]).includes(s)) status = s as KbStatus;
    } else if (key === 'tags' || key === 'теги') tags = val.split(/[,;]/).map((t) => t.trim()).filter(Boolean);
    else {
      const v = val.toLowerCase();
      scope = v.startsWith('arch') || v.startsWith('архит') ? 'architect' : v.startsWith('exec') || v.startsWith('испол') ? 'executor' : 'all';
    }
  }
  return { title: title.slice(0, 300) || 'Без названия', body: lines.join('\n').trim(), category, status, scope, tags };
}

/** Markdown: every "## " section is an entry; without H2 the whole file is one entry (title = "# " heading or file name). */
export function parseMarkdown(name: string, text: string, defCat: KbCategory, defStatus: KbStatus): ParsedEntry[] {
  const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  let content = text;
  let fileCat = defCat;
  let fileStatus = defStatus;
  if (fm) {
    content = text.slice(fm[0].length);
    const p = parseSection('x', fm[1], defCat, defStatus);
    fileCat = p.category;
    fileStatus = p.status;
  }
  const h1 = content.match(/^#\s+(.+)$/m)?.[1]?.trim();
  const parts = content.split(/^##\s+/m);
  if (parts.length > 1) {
    return parts
      .slice(1)
      .map((sec) => {
        const nl = sec.indexOf('\n');
        return parseSection(nl < 0 ? sec : sec.slice(0, nl), nl < 0 ? '' : sec.slice(nl + 1), fileCat, fileStatus);
      })
      .filter((e) => e.body || e.title);
  }
  const body = content.replace(/^#\s+.+$/m, '').trim();
  return [parseSection(h1 ?? name.replace(/\.[^.]+$/, ''), body, fileCat, fileStatus)];
}

/** Text: blocks separated by a line of "---" (or "==="); title = first line if short, else the file name. */
export function parseText(name: string, text: string, defCat: KbCategory, defStatus: KbStatus): ParsedEntry[] {
  const blocks = text.split(/^\s*(?:-{3,}|={3,})\s*$/m).map((b) => b.trim()).filter(Boolean);
  return blocks.map((b, i) => {
    const [first, ...rest] = b.split(/\r?\n/);
    const titled = first.length <= 120 && rest.length > 0;
    const base = name.replace(/\.[^.]+$/, '');
    return parseSection(titled ? first : blocks.length > 1 ? `${base} (${i + 1})` : base, titled ? rest.join('\n') : b, defCat, defStatus);
  });
}

/** JSON: an Agent Hub profile export, {entries:[…]}, or an array of {title, body, category, status, tags, scope}. */
export function parseJsonEntries(text: string, defCat: KbCategory, defStatus: KbStatus): ParsedEntry[] {
  const data = JSON.parse(text);
  const list: any[] = Array.isArray(data) ? data : Array.isArray(data?.entries) ? data.entries : [];
  if (!list.length) throw new HubError('JSON: не найден массив записей (ожидается массив или поле "entries")');
  return list.map((e: any) => {
    if (Array.isArray(e.versions) && e.versions.length) {
      const versions = [...e.versions]
        .sort((a: any, b: any) => (a.version ?? 0) - (b.version ?? 0))
        .map((v: any) => ({
          title: String(v.title ?? 'Без названия').slice(0, 300),
          body: String(v.body ?? ''),
          category: normalizeCategory(v.category, defCat),
          scope: (['all', 'architect', 'executor'].includes(v.scope) ? v.scope : 'all') as KbScope,
          tags: Array.isArray(v.tags) ? v.tags.map(String) : [],
          status: (KB_STATUSES as readonly string[]).includes(v.status) ? (v.status as KbStatus) : defStatus,
          note: String(v.note ?? ''),
          rationale: String(v.rationale ?? ''),
          sources: Array.isArray(v.sources) ? v.sources : [],
        }));
      const last = versions.at(-1)!;
      return { ...last, versions, alwaysInclude: !!e.alwaysInclude } as ParsedEntry;
    }
    return {
      title: String(e.title ?? 'Без названия').slice(0, 300),
      body: String(e.body ?? e.text ?? e.content ?? ''),
      category: normalizeCategory(e.category, defCat),
      status: (KB_STATUSES as readonly string[]).includes(String(e.status).toUpperCase()) ? (String(e.status).toUpperCase() as KbStatus) : defStatus,
      scope: (['all', 'architect', 'executor'].includes(e.scope) ? e.scope : 'all') as KbScope,
      tags: Array.isArray(e.tags) ? e.tags.map(String) : [],
      alwaysInclude: !!e.alwaysInclude,
    };
  });
}

// -------------------------------------------------------------- registry

export class KnowledgeBase {
  constructor(
    private db: DatabaseSync,
    private emit: (e: HubEvent) => void,
  ) {}

  private changed(profileId: string) {
    this.emit({ type: 'knowledge.updated', profileId });
  }

  // ---- profiles
  listProfiles(): Profile[] {
    return this.db.prepare('SELECT * FROM profiles ORDER BY name').all().map(toProfile);
  }

  getProfile(id: string): Profile {
    const r = this.db.prepare('SELECT * FROM profiles WHERE id = ?').get(id);
    if (!r) throw new HubError('profile not found', 404);
    return toProfile(r);
  }

  createProfile(input: Partial<Profile> & { name: string }): Profile {
    const id = newId('pf');
    this.db.prepare('INSERT INTO profiles (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)').run(id, input.name, now(), now());
    return this.updateProfile(id, input);
  }

  updateProfile(id: string, patch: Partial<Profile>): Profile {
    this.getProfile(id);
    for (const k of PROFILE_TEXT_FIELDS) {
      if (patch[k] !== undefined) this.db.prepare(`UPDATE profiles SET ${PROFILE_COLS[k]} = ?, updated_at = ? WHERE id = ?`).run(String(patch[k]), now(), id);
    }
    this.changed(id);
    return this.getProfile(id);
  }

  deleteProfile(id: string) {
    this.getProfile(id);
    this.db.prepare('UPDATE projects SET profile_id = NULL WHERE profile_id = ?').run(id);
    this.db.prepare('DELETE FROM profiles WHERE id = ?').run(id);
    this.changed(id);
  }

  // ---- entries & versions
  listEntries(profileId: string): KbEntry[] {
    const entries = this.db.prepare('SELECT * FROM kb_entries WHERE profile_id = ? ORDER BY created_at').all(profileId);
    const versions = this.db.prepare('SELECT * FROM kb_versions WHERE profile_id = ? ORDER BY version DESC').all(profileId).map(toVersion);
    const by = new Map<string, KbVersion[]>();
    for (const v of versions) by.set(v.entryId, [...(by.get(v.entryId) ?? []), v]);
    return entries.map((r) => {
      const vs = by.get(String(r.id)) ?? [];
      return { id: String(r.id), profileId, alwaysInclude: !!r.always_include, createdAt: String(r.created_at), versions: vs, active: vs.find((v) => v.status === 'ACTIVE') ?? null };
    });
  }

  getEntry(entryId: string): KbEntry {
    const r = this.db.prepare('SELECT profile_id FROM kb_entries WHERE id = ?').get(entryId);
    if (!r) throw new HubError(`knowledge entry ${entryId} not found`, 404);
    return this.listEntries(String(r.profile_id)).find((e) => e.id === entryId)!;
  }

  getVersion(versionId: string): KbVersion {
    const r = this.db.prepare('SELECT * FROM kb_versions WHERE id = ?').get(versionId);
    if (!r) throw new HubError('knowledge version not found', 404);
    return toVersion(r);
  }

  createEntry(profileId: string, input: EntryInput, author: string, origin: KbVersion['origin'], alwaysInclude = false): KbEntry {
    this.getProfile(profileId);
    const id = newId('kb');
    this.db.prepare('INSERT INTO kb_entries (id, profile_id, always_include, created_at) VALUES (?, ?, ?, ?)').run(id, profileId, alwaysInclude ? 1 : 0, now());
    this.insertVersion(id, profileId, 1, input, author, origin);
    this.changed(profileId);
    return this.getEntry(id);
  }

  /** New immutable version. If it is ACTIVE, the previously active version is deprecated. */
  addVersion(entryId: string, input: Partial<EntryInput>, author: string, origin: KbVersion['origin']): KbVersion {
    const e = this.getEntry(entryId);
    const base = e.versions[0];
    const next = (base?.version ?? 0) + 1;
    const merged: EntryInput = {
      title: input.title ?? base.title,
      body: input.body ?? base.body,
      category: input.category ?? base.category,
      scope: input.scope ?? base.scope,
      tags: input.tags ?? base.tags,
      status: input.status ?? 'DRAFT',
      note: input.note ?? '',
      rationale: input.rationale ?? '',
      sources: input.sources ?? [],
      projectId: input.projectId ?? null,
    };
    const id = this.insertVersion(entryId, e.profileId, next, merged, author, origin);
    this.changed(e.profileId);
    return this.getVersion(id);
  }

  private insertVersion(entryId: string, profileId: string, version: number, i: EntryInput, author: string, origin: KbVersion['origin']): string {
    const id = newId('kbv');
    const status = i.status ?? 'ACTIVE';
    this.db.exec('BEGIN');
    try {
      if (status === 'ACTIVE') this.db.prepare("UPDATE kb_versions SET status = 'DEPRECATED' WHERE entry_id = ? AND status = 'ACTIVE'").run(entryId);
      this.db
        .prepare(
          `INSERT INTO kb_versions (id, entry_id, profile_id, version, title, body, category, scope, tags, status, author, origin, note, rationale, sources, project_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          entryId,
          profileId,
          version,
          i.title,
          i.body,
          i.category,
          i.scope ?? 'all',
          JSON.stringify(i.tags ?? []),
          status,
          author,
          origin,
          i.note ?? '',
          i.rationale ?? '',
          JSON.stringify(i.sources ?? []),
          i.projectId ?? null,
          now(),
        );
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    return id;
  }

  /** Status is the only mutable part of a version. Activating deprecates the entry's other active version. */
  setStatus(versionId: string, status: KbStatus, note?: string): KbVersion {
    const v = this.getVersion(versionId);
    this.db.exec('BEGIN');
    try {
      if (status === 'ACTIVE') this.db.prepare("UPDATE kb_versions SET status = 'DEPRECATED' WHERE entry_id = ? AND status = 'ACTIVE' AND id != ?").run(v.entryId, v.id);
      this.db.prepare('UPDATE kb_versions SET status = ? WHERE id = ?').run(status, v.id);
      if (note) this.db.prepare("UPDATE kb_versions SET note = CASE WHEN note = '' THEN ? ELSE note || ' · ' || ? END WHERE id = ?").run(note, note, v.id);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    this.changed(v.profileId);
    return this.getVersion(v.id);
  }

  setAlwaysInclude(entryId: string, on: boolean) {
    const e = this.getEntry(entryId);
    this.db.prepare('UPDATE kb_entries SET always_include = ? WHERE id = ?').run(on ? 1 : 0, entryId);
    this.changed(e.profileId);
  }

  /** ACTIVE versions of a profile (what agents are allowed to use). */
  activeVersions(profileId: string, role: Role | null = null): { v: KbVersion; always: boolean }[] {
    return this.listEntries(profileId)
      .filter((e) => e.active && inScope(e.active, role))
      .map((e) => ({ v: e.active!, always: e.alwaysInclude }));
  }

  search(profileId: string, query: string, opts: { category?: KbCategory; role?: Role | null; limit?: number } = {}) {
    const q = new Set(tokens(query));
    return this.activeVersions(profileId, opts.role ?? null)
      .filter(({ v }) => !opts.category || v.category === opts.category)
      .map(({ v }) => ({ v, score: scoreVersion(v, q) }))
      .filter((x) => !q.size || x.score > 0)
      .sort((a, b) => b.score - a.score || a.v.title.localeCompare(b.v.title))
      .slice(0, opts.limit ?? 10);
  }

  /**
   * Knowledge for one agent turn: always-include rules + the most relevant ones to the current work
   * (full text, bounded), and a title index of the rest — never the whole base.
   */
  selectContext(profileId: string, role: Role, workText: string, maxEntries = 8, maxChars = 9000): Pick<AgentContextBundle, 'knowledge' | 'knowledgeIndex' | 'knowledgeTotal'> {
    const actives = this.activeVersions(profileId, role);
    const q = new Set(tokens(workText));
    const ranked = actives
      .map((x) => ({ ...x, score: scoreVersion(x.v, q) }))
      .sort((a, b) => Number(b.always) - Number(a.always) || b.score - a.score || a.v.title.localeCompare(b.v.title));
    const chosen: typeof ranked = [];
    let chars = 0;
    for (const x of ranked) {
      const fits = chosen.length < maxEntries && chars + Math.min(x.v.body.length, 1500) <= maxChars;
      if (x.always || (fits && (x.score > 0 || actives.length <= maxEntries))) {
        chosen.push(x);
        chars += Math.min(x.v.body.length, 1500);
      }
    }
    const chosenIds = new Set(chosen.map((x) => x.v.entryId));
    return {
      knowledge: chosen.map(({ v }) => ({
        id: v.entryId,
        title: v.title,
        category: v.category,
        scope: v.scope,
        body: v.body.length > 1500 ? v.body.slice(0, 1500) + '… (truncated — kb_get for the full text)' : v.body,
      })),
      knowledgeIndex: ranked
        .filter((x) => !chosenIds.has(x.v.entryId))
        .slice(0, 40)
        .map(({ v }) => ({ id: v.entryId, title: v.title, category: v.category })),
      knowledgeTotal: actives.length,
    };
  }

  /** Agent proposals waiting for the user (DRAFT versions created by agents). */
  proposals(profileId: string): KbVersion[] {
    return this.db
      .prepare("SELECT * FROM kb_versions WHERE profile_id = ? AND origin = 'agent' AND status = 'DRAFT' ORDER BY created_at DESC")
      .all(profileId)
      .map(toVersion);
  }

  // ---- reference files
  listFiles(profileId: string): ProfileFile[] {
    return this.db.prepare('SELECT * FROM profile_files WHERE profile_id = ? ORDER BY created_at').all(profileId).map(toFile);
  }

  getFile(id: string): ProfileFile {
    const r = this.db.prepare('SELECT * FROM profile_files WHERE id = ?').get(id);
    if (!r) throw new HubError('reference file not found', 404);
    return toFile(r);
  }

  addFile(profileId: string, f: Omit<ProfileFile, 'id' | 'profileId' | 'createdAt'>): ProfileFile {
    this.getProfile(profileId);
    const id = newId('pff');
    this.db
      .prepare('INSERT INTO profile_files (id, profile_id, entry_id, name, description, mime, size, sha256, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, profileId, f.entryId, f.name, f.description, f.mime, f.size, f.sha256, now());
    this.changed(profileId);
    return this.getFile(id);
  }

  deleteFile(id: string): ProfileFile {
    const f = this.getFile(id);
    this.db.prepare('DELETE FROM profile_files WHERE id = ?').run(id);
    this.changed(f.profileId);
    return f;
  }

  /** Is this blob still referenced by any file of the profile (shared content-addressed storage)? */
  blobInUse(profileId: string, sha256: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM profile_files WHERE profile_id = ? AND sha256 = ? LIMIT 1').get(profileId, sha256);
  }

  // ---- import / export
  /** Create entries from parsed import data (version history preserved for Agent Hub exports). */
  importParsed(profileId: string, parsed: ParsedEntry[]): KbEntry[] {
    const created: KbEntry[] = [];
    for (const p of parsed) {
      const versions = p.versions?.length ? p.versions : [{ title: p.title, body: p.body, category: p.category, scope: p.scope, tags: p.tags, status: p.status }];
      // Insert versions oldest → newest; ACTIVE status is restored after all are in place (only one may be active).
      const first = versions[0];
      const entry = this.createEntry(profileId, { ...first, status: 'DRAFT' } as EntryInput, 'import', 'import', !!p.alwaysInclude);
      const ids = [entry.versions[0].id];
      for (const v of versions.slice(1)) ids.push(this.addVersion(entry.id, { ...v, status: 'DRAFT' }, 'import', 'import').id);
      versions.forEach((v, i) => {
        if (v.status && v.status !== 'DRAFT') this.setStatus(ids[i], v.status);
      });
      created.push(this.getEntry(entry.id));
    }
    return created;
  }

  exportProfile(profileId: string, files: { file: ProfileFile; contentBase64?: string }[]) {
    const p = this.getProfile(profileId);
    let redacted = 0;
    const clean = (s: string) => {
      const r = redactSecrets(s);
      redacted += r.count;
      return r.text;
    };
    const entries = this.listEntries(profileId).map((e) => ({
      alwaysInclude: e.alwaysInclude,
      versions: [...e.versions].reverse().map((v) => ({
        version: v.version,
        title: clean(v.title),
        body: clean(v.body),
        category: v.category,
        scope: v.scope,
        tags: v.tags,
        status: v.status,
        author: v.author,
        origin: v.origin,
        note: clean(v.note),
        rationale: clean(v.rationale),
        sources: v.sources,
        createdAt: v.createdAt,
      })),
    }));
    const profile = Object.fromEntries(PROFILE_TEXT_FIELDS.map((k) => [k, clean(p[k])]));
    return {
      format: 'agent-hub-profile',
      formatVersion: 1,
      exportedAt: now(),
      profile,
      entries,
      files: files.map(({ file, contentBase64 }) => ({
        name: file.name,
        description: clean(file.description),
        mime: file.mime,
        size: file.size,
        sha256: file.sha256,
        ...(contentBase64 ? { contentBase64 } : {}),
      })),
      redactedSecrets: redacted,
    };
  }
}
