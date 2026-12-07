// Runner side of artifact registration: everything that touches project files happens here.
//  1. resolve the path inside the project directory, refusing traversal and symlink escapes;
//  2. copy the file to an immutable snapshot (.agent-hub/versions/…) and hash the *copy*,
//     so the hash always matches the bytes we keep even if the file changes meanwhile;
//  3. upload the snapshot to the hub's blob store (streamed, verified by sha256 on the hub).
import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { guessMime, normalizeProjectRelPath, type ArtifactIngestResult } from '@agent-hub/shared';

/** Internal folder inside the project directory; ignored by git, never registrable. */
export const INTERNAL_DIR = '.agent-hub';
const VERSIONS_DIR = `${INTERNAL_DIR}/versions`;

const inside = (root: string, p: string) => {
  const rel = relative(root, p);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
};

/**
 * Resolve a project-relative path to a real file inside `workdir`.
 * Rejects absolute paths, "..", .git/ and .agent-hub/, non-regular files, and symlinks (or symlinked
 * parent folders/junctions) that point outside the project directory.
 */
export async function resolveProjectFile(workdir: string, rawPath: string): Promise<{ rel: string; abs: string; real: string }> {
  const rel = normalizeProjectRelPath(rawPath);
  if (!rel) throw new Error(`недопустимый путь "${rawPath}": только относительные пути внутри рабочей папки, без ".."`);
  const top = rel.split('/')[0].toLowerCase();
  if (top === '.git' || top === INTERNAL_DIR) throw new Error(`${rel}: служебные файлы (.git, ${INTERNAL_DIR}) нельзя регистрировать`);
  const root = await realpath(workdir);
  const abs = resolve(root, ...rel.split('/'));
  if (!inside(root, abs)) throw new Error(`${rel}: путь выходит за пределы рабочей папки`);
  let real: string;
  try {
    real = await realpath(abs);
  } catch {
    throw new Error(`${rel}: файл не найден в рабочей папке`);
  }
  if (!inside(root, real)) throw new Error(`${rel}: ссылка ведёт за пределы рабочей папки (${real})`);
  const st = await stat(real);
  if (!st.isFile()) throw new Error(`${rel}: это не обычный файл`);
  return { rel, abs, real };
}

async function sha256File(path: string): Promise<string> {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(path)) h.update(chunk as Buffer);
  return h.digest('hex');
}

/** Make sure the internal folder exists and is ignored by git (media must not land in git automatically). */
async function ensureInternalDir(root: string) {
  const dir = join(root, INTERNAL_DIR);
  await mkdir(join(root, ...VERSIONS_DIR.split('/')), { recursive: true });
  const gi = join(dir, '.gitignore');
  if (!existsSync(gi)) await writeFile(gi, '# agent-hub internal data (artifact version snapshots)\n*\n');
}

export interface HubBlobApi {
  exists(sha256: string): Promise<{ exists: boolean; maxBytes: number }>;
  upload(sha256: string, file: string, size: number): Promise<void>;
}

export async function ingestFile(workdir: string, rawPath: string, hub: HubBlobApi): Promise<ArtifactIngestResult> {
  const { rel, real } = await resolveProjectFile(workdir, rawPath);
  const root = await realpath(workdir);
  await ensureInternalDir(root);

  // Copy first, hash the copy: the snapshot and its hash always agree.
  const tmp = join(root, ...VERSIONS_DIR.split('/'), `.incoming-${process.pid}-${Date.now()}`);
  await copyFile(real, tmp);
  let sha: string;
  let size: number;
  try {
    sha = await sha256File(tmp);
    size = (await lstat(tmp)).size;
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
  const snapName = `${sha.slice(0, 16)}-${basename(rel).replace(/[^\w.\-]/g, '_')}`;
  const snapshotRel = `${VERSIONS_DIR}/${snapName}`;
  const snapshotAbs = join(root, ...snapshotRel.split('/'));
  if (existsSync(snapshotAbs)) await rm(tmp, { force: true });
  else {
    await rename(tmp, snapshotAbs);
    await chmod(snapshotAbs, 0o444).catch(() => {}); // read-only marker; on Windows sets the read-only attribute
  }

  let storedOnHub = false;
  const { exists, maxBytes } = await hub.exists(sha);
  if (exists) storedOnHub = true;
  else if (size <= maxBytes) {
    await hub.upload(sha, snapshotAbs, size);
    storedOnHub = true;
  }
  return { path: rel, snapshotPath: snapshotRel, mime: guessMime(rel), size, sha256: sha, storedOnHub };
}

/**
 * Download a profile reference file into <dir>/.agent-hub/references/ (read-only, git-ignored),
 * verifying its sha256. Returns the path relative to `dir`.
 */
export async function downloadReference(
  dir: string,
  name: string,
  sha256: string,
  open: () => Promise<ReadableStream<Uint8Array>>,
): Promise<{ path: string; size: number }> {
  const root = await realpath(dir);
  await ensureInternalDir(root);
  const refDir = join(root, INTERNAL_DIR, 'references');
  await mkdir(refDir, { recursive: true });
  const fileName = `${sha256.slice(0, 16)}-${basename(name).replace(/[^\w.\-]/g, '_')}`;
  const rel = `${INTERNAL_DIR}/references/${fileName}`;
  const final = join(refDir, fileName);
  if (existsSync(final)) return { path: rel, size: (await lstat(final)).size };
  const tmp = join(refDir, `.incoming-${process.pid}-${Date.now()}`);
  const hash = createHash('sha256');
  let size = 0;
  try {
    const { createWriteStream } = await import('node:fs');
    const { pipeline } = await import('node:stream/promises');
    await pipeline(
      Readable.fromWeb((await open()) as any),
      async function* (src: AsyncIterable<Buffer>) {
        for await (const chunk of src) {
          size += chunk.length;
          hash.update(chunk);
          yield chunk;
        }
      },
      createWriteStream(tmp),
    );
    if (hash.digest('hex') !== sha256) throw new Error('контрольная сумма референса не совпала');
    await rename(tmp, final);
    await chmod(final, 0o444).catch(() => {});
    return { path: rel, size };
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
}

/** Streamed upload body for fetch (no buffering of large files). */
export function fileBody(path: string): ReadableStream {
  return Readable.toWeb(createReadStream(path)) as unknown as ReadableStream;
}

