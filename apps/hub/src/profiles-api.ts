// REST API for project profiles, the knowledge base, reference files, import and export.
// Registered inside the authenticated /api scope (admin token).
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { KB_CATEGORIES, KB_STATUSES, guessMime, type KbCategory, type KbStatus } from '@agent-hub/shared';
import { PROFILE_TEXT_FIELDS, parseJsonEntries, parseMarkdown, parseText, type ParsedEntry } from './knowledge.ts';
import { HubError, type Store } from './store.ts';

const FILE_MAX_BYTES = Number(process.env.HUB_PROFILE_FILE_MAX_MB ?? 200) * 1024 * 1024;
const EXPORT_FILES_MAX_BYTES = 100 * 1024 * 1024;

const category = z.enum(KB_CATEGORIES);
const status = z.enum(KB_STATUSES);
const scope = z.enum(['all', 'architect', 'executor']);
const tags = z.array(z.string().trim().min(1).max(60)).max(30);
const profileFields = z.object(Object.fromEntries(PROFILE_TEXT_FIELDS.map((k) => [k, z.string().max(k === 'name' ? 200 : 50_000)])) as Record<(typeof PROFILE_TEXT_FIELDS)[number], z.ZodString>);

const blob = (dir: string, profileId: string, sha: string) => join(dir, profileId, sha);

/** Stream a request body to the profile's blob store, verifying size; returns sha256 + size. */
async function storeUpload(dir: string, profileId: string, body: NodeJS.ReadableStream): Promise<{ sha256: string; size: number }> {
  await mkdir(join(dir, profileId), { recursive: true });
  const tmp = join(dir, profileId, `.upload-${process.pid}-${Date.now()}`);
  const hash = createHash('sha256');
  let size = 0;
  try {
    await pipeline(
      body as any,
      async function* (source: AsyncIterable<Buffer>) {
        for await (const chunk of source) {
          size += chunk.length;
          if (size > FILE_MAX_BYTES) throw new HubError('файл больше лимита (HUB_PROFILE_FILE_MAX_MB)', 413);
          hash.update(chunk);
          yield chunk;
        }
      },
      createWriteStream(tmp),
    );
    const sha256 = hash.digest('hex');
    const final = blob(dir, profileId, sha256);
    if (existsSync(final)) await rm(tmp, { force: true });
    else await rename(tmp, final);
    return { sha256, size };
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
}

export function registerProfileRoutes(api: FastifyInstance, store: Store, dir: string) {
  const kb = store.kb;

  api.get('/profiles', async () => {
    const projects = store.listProjects();
    return kb.listProfiles().map((p) => {
      const entries = kb.listEntries(p.id);
      return {
        ...p,
        projects: projects.filter((x) => x.profileId === p.id).map((x) => ({ id: x.id, name: x.name })),
        entryCount: entries.length,
        activeCount: entries.filter((e) => e.active).length,
        proposalCount: kb.proposals(p.id).length,
      };
    });
  });

  api.post('/profiles', async (req) => kb.createProfile(profileFields.partial().extend({ name: z.string().trim().min(1).max(200) }).parse(req.body)));

  api.get('/profiles/:id', async (req) => {
    const id = (req.params as any).id as string;
    const profile = kb.getProfile(id);
    const approvals = new Map<string, { approvalId: string; projectId: string }>();
    for (const p of store.listProjects()) {
      for (const a of store.getState(p.id).approvals) {
        if (a.kind === 'knowledge' && a.status === 'pending' && a.kbVersionId) approvals.set(a.kbVersionId, { approvalId: a.id, projectId: p.id });
      }
    }
    return {
      profile,
      entries: kb.listEntries(id),
      files: kb.listFiles(id),
      proposals: kb.proposals(id).map((v) => ({ ...v, approval: approvals.get(v.id) ?? null })),
      projects: store.listProjects().filter((x) => x.profileId === id).map((x) => ({ id: x.id, name: x.name, kind: x.kind })),
    };
  });

  api.patch('/profiles/:id', async (req) => kb.updateProfile((req.params as any).id, profileFields.partial().parse(req.body)));

  api.delete('/profiles/:id', async (req) => {
    const id = (req.params as any).id as string;
    kb.deleteProfile(id);
    if (/^pf_[a-z0-9]+$/.test(id)) await rm(join(dir, id), { recursive: true, force: true });
    return { ok: true };
  });

  // ---- knowledge entries
  const entryBody = z.object({
    title: z.string().trim().min(1).max(300),
    body: z.string().max(50_000),
    category,
    scope: scope.default('all'),
    tags: tags.default([]),
    status: status.default('ACTIVE'),
    note: z.string().max(2000).default(''),
    alwaysInclude: z.boolean().default(false),
  });
  api.post('/profiles/:id/entries', async (req) => {
    const b = entryBody.parse(req.body);
    return kb.createEntry((req.params as any).id, b, 'human', 'user', b.alwaysInclude);
  });

  api.post('/kb/entries/:id/versions', async (req) => {
    const b = entryBody.partial().extend({ status: status.default('ACTIVE') }).parse(req.body);
    return kb.addVersion((req.params as any).id, b, 'human', 'user');
  });

  api.patch('/kb/entries/:id', async (req) => {
    const b = z.object({ alwaysInclude: z.boolean() }).parse(req.body);
    kb.setAlwaysInclude((req.params as any).id, b.alwaysInclude);
    return kb.getEntry((req.params as any).id);
  });

  /** Status is the only mutable property of a version (content is immutable). */
  api.post('/kb/versions/:id/status', async (req) => {
    const b = z.object({ status, note: z.string().max(2000).optional() }).parse(req.body);
    return store.setKbStatus((req.params as any).id, b.status, b.note);
  });

  // ---- reference files
  api.post('/profiles/:id/files', async (req) => {
    const id = (req.params as any).id as string;
    kb.getProfile(id);
    const q = z
      .object({ name: z.string().trim().min(1).max(200), description: z.string().max(2000).default(''), entryId: z.string().optional() })
      .parse(req.query ?? {});
    if (q.entryId && kb.getEntry(q.entryId).profileId !== id) throw new HubError('entry belongs to another profile', 403);
    const body = req.body as NodeJS.ReadableStream;
    if (!body || typeof (body as any).pipe !== 'function') throw new HubError('expected application/octet-stream body');
    const { sha256, size } = await storeUpload(dir, id, body);
    return kb.addFile(id, { entryId: q.entryId ?? null, name: q.name.replace(/[\\/]/g, '_'), description: q.description, mime: guessMime(q.name), size, sha256 });
  });

  api.delete('/profile-files/:id', async (req) => {
    const f = kb.deleteFile((req.params as any).id);
    if (!kb.blobInUse(f.profileId, f.sha256)) await rm(blob(dir, f.profileId, f.sha256), { force: true });
    return { ok: true };
  });

  // Runner: download a reference file (to place it in an agent's working directory).
  api.get('/runner/profile-files/:id', async (req, reply: FastifyReply) => {
    const f = kb.getFile((req.params as any).id);
    const p = blob(dir, f.profileId, f.sha256);
    if (!existsSync(p)) throw new HubError('file missing on the hub', 404);
    return reply.header('content-type', 'application/octet-stream').header('content-length', String(f.size)).send(createReadStream(p));
  });

  // ---- export / import
  api.get('/profiles/:id/export', async (req, reply) => {
    const id = (req.params as any).id as string;
    const withFiles = (req.query as Record<string, string>)?.files === '1';
    let budget = EXPORT_FILES_MAX_BYTES;
    const files = [];
    for (const file of kb.listFiles(id)) {
      let contentBase64: string | undefined;
      const p = blob(dir, id, file.sha256);
      if (withFiles && existsSync(p) && file.size <= budget) {
        contentBase64 = (await readFile(p)).toString('base64');
        budget -= file.size;
      }
      files.push({ file, contentBase64 });
    }
    const data = kb.exportProfile(id, files);
    const name = (kb.getProfile(id).name.replace(/[^\w.-]+/g, '_') || 'profile') + '.agent-hub-profile.json';
    return reply.header('content-disposition', `attachment; filename="${name}"`).send(data);
  });

  /** Import an Agent Hub profile export as a NEW profile (structure, categories, statuses, versions, files). */
  api.post('/profiles/import', { bodyLimit: 300 * 1024 * 1024 }, async (req) => {
    const data = z
      .object({
        format: z.literal('agent-hub-profile'),
        profile: profileFields.partial().extend({ name: z.string().min(1).max(200) }),
        entries: z.array(z.any()).default([]),
        files: z.array(z.object({ name: z.string(), description: z.string().default(''), mime: z.string().optional(), size: z.number().optional(), sha256: z.string().optional(), contentBase64: z.string().optional() })).default([]),
      })
      .parse(req.body);
    const profile = kb.createProfile(data.profile);
    const parsed = parseJsonEntries(JSON.stringify({ entries: data.entries }), 'OTHER', 'DRAFT');
    const entries = kb.importParsed(profile.id, parsed);
    let filesImported = 0;
    for (const f of data.files) {
      if (!f.contentBase64) continue;
      const buf = Buffer.from(f.contentBase64, 'base64');
      const sha256 = createHash('sha256').update(buf).digest('hex');
      if (f.sha256 && f.sha256 !== sha256) throw new HubError(`file ${f.name}: sha256 mismatch`, 422);
      await mkdir(join(dir, profile.id), { recursive: true });
      await writeFile(blob(dir, profile.id, sha256), buf);
      kb.addFile(profile.id, { entryId: null, name: f.name.replace(/[\\/]/g, '_'), description: f.description, mime: guessMime(f.name), size: buf.length, sha256 });
      filesImported++;
    }
    return { profile, entries: entries.length, files: filesImported, skippedFiles: data.files.length - filesImported };
  });

  /** Batch import of knowledge entries from Markdown / TXT / JSON files into an existing profile. */
  api.post('/profiles/:id/import-entries', { bodyLimit: 50 * 1024 * 1024 }, async (req) => {
    const id = (req.params as any).id as string;
    kb.getProfile(id);
    const b = z
      .object({
        files: z.array(z.object({ name: z.string().min(1).max(300), content: z.string().max(20 * 1024 * 1024) })).min(1).max(500),
        defaultCategory: category.default('OTHER'),
        status: status.default('ACTIVE'),
        dryRun: z.boolean().default(false),
      })
      .parse(req.body);
    const parsed: (ParsedEntry & { file: string })[] = [];
    const errors: { file: string; error: string }[] = [];
    for (const f of b.files) {
      try {
        const ext = f.name.toLowerCase().split('.').pop();
        const list =
          ext === 'json'
            ? parseJsonEntries(f.content, b.defaultCategory as KbCategory, b.status as KbStatus)
            : ext === 'md' || ext === 'markdown'
              ? parseMarkdown(f.name, f.content, b.defaultCategory as KbCategory, b.status as KbStatus)
              : ext === 'txt'
                ? parseText(f.name, f.content, b.defaultCategory as KbCategory, b.status as KbStatus)
                : (() => {
                    throw new Error('поддерживаются .md, .txt и .json');
                  })();
        for (const e of list) parsed.push({ ...e, file: f.name });
      } catch (e) {
        errors.push({ file: f.name, error: (e as Error).message });
      }
    }
    const preview = parsed.map((e) => ({ file: e.file, title: e.title, category: e.category, status: e.status, scope: e.scope, tags: e.tags, versions: e.versions?.length ?? 1, chars: e.body.length }));
    if (b.dryRun) return { dryRun: true, entries: preview, errors };
    const created = kb.importParsed(id, parsed);
    return { dryRun: false, imported: created.length, entries: preview, errors };
  });
}

/** Public (token in query) download of a reference file for the browser. */
export function registerProfileFileDownload(app: FastifyInstance, store: Store, dir: string, isAdmin: (req: FastifyRequest) => boolean | Promise<boolean>) {
  app.get('/profile-files/:id', async (req, reply) => {
    if (!(await isAdmin(req))) return reply.code(401).send({ error: 'unauthorized' });
    const f = store.kb.getFile((req.params as any).id);
    const p = blob(dir, f.profileId, f.sha256);
    if (!existsSync(p)) return reply.code(404).send({ error: 'file missing' });
    const dl = (req.query as Record<string, string>).download === '1';
    return reply
      .header('content-type', f.mime)
      .header('content-length', String(f.size))
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox")
      .header('content-disposition', `${dl ? 'attachment' : 'inline'}; filename="${f.name.replace(/[^\w.-]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(f.name)}`)
      .send(createReadStream(p));
  });
}
