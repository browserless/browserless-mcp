import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { tagId } from './owner.js';
import { hashToken } from './utils.js';

export type DownloadOwner = string;

export const downloadOwner = (token: string): DownloadOwner =>
  `t:${hashToken(token)}`;

// A captured download (or staged upload) persisted to the server's filesystem;
// bytes stay on disk (never in context). Dropped on TTL, session end, or fetch.
export interface StoredDownload {
  id: string;
  path: string;
  filename: string;
  mimeType: string;
  size: number;
  expiresAt: number;
  owner: DownloadOwner;
  sessionId?: string;
}

interface StoreEntry extends StoredDownload {
  timer?: ReturnType<typeof setTimeout>;
}

export const DOWNLOAD_URI_SCHEME = 'browserless-download';

const TTL_MS = 15 * 60 * 1000;

// Hard ceiling on a single file transfer (mirrors the enterprise cap).
export const FILE_TRANSFER_MAX_BYTES = 50 * 1024 * 1024;

// Conservative decoded limit verified with Claude Code's 16 MB SSE-event cap.
export const NATIVE_ARTIFACT_MAX_BYTES = 10 * 1024 * 1024;

const EXTENSION_BY_MIME: Record<string, string> = {
  'application/pdf': '.pdf',
  'application/zip': '.zip',
  'application/json': '.json',
  'text/plain': '.txt',
  'text/html': '.html',
  'text/csv': '.csv',
  'application/xml': '.xml',
  'text/xml': '.xml',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'audio/mpeg': '.mp3',
  'audio/wav': '.wav',
  'video/webm': '.webm',
};

/** Use a known extension for client persistence, never a MIME-derived path. */
export const downloadExtension = (mimeType: string): string =>
  EXTENSION_BY_MIME[mimeType.split(';')[0].trim().toLowerCase()] ?? '.bin';

const store = new Map<string, StoreEntry>();
const pendingWrites = new Set<{
  sessionId?: string;
  cancelled: boolean;
  done: Promise<void>;
}>();
const pendingRemovals = new Set<Promise<void>>();
let closing = false;

// Where captured files land on the MCP server. Defaults to a temp dir; override
// with BROWSERLESS_DOWNLOAD_DIR (e.g. a stable folder in local/stdio setups).
export const downloadsDir = (): string =>
  process.env.BROWSERLESS_DOWNLOAD_DIR ||
  join(tmpdir(), 'browserless-mcp-downloads');

/** Build the handle URI for a stored download id. */
export const downloadUri = (id: string): string =>
  `${DOWNLOAD_URI_SCHEME}://${id}`;

/** Canonical read URI; the existing short URI remains the upload handle. */
export const downloadResourceUri = (
  record: Pick<StoredDownload, 'id' | 'filename'>,
): string => `${downloadUri(record.id)}/${encodeURIComponent(record.filename)}`;

const idFromHandle = (handle: string): string =>
  handle.startsWith(`${DOWNLOAD_URI_SCHEME}://`)
    ? handle.slice(`${DOWNLOAD_URI_SCHEME}://`.length)
    : handle;

// Strip the internal timer handle before handing an entry to callers.
const toRecord = (entry: StoreEntry): StoredDownload => {
  const { timer: _timer, ...record } = entry;
  return record;
};

const dropEntry = (entry: StoreEntry): void => {
  if (entry.timer) clearTimeout(entry.timer);
  store.delete(entry.id);
  const removal = rm(entry.path, { force: true }).catch(() => {});
  pendingRemovals.add(removal);
  void removal.then(() => pendingRemovals.delete(removal));
};

// Persist bytes to disk under a fresh handle. `sessionId` ties the file to an
// MCP session for cleanup on session end (no session → TTL only).
export const storeDownload = async (
  filename: string,
  mimeType: string,
  data: Buffer,
  owner: DownloadOwner,
  sessionId?: string,
): Promise<StoredDownload> => {
  if (closing) throw new Error('MCP download store is closing.');
  if (data.byteLength > FILE_TRANSFER_MAX_BYTES) {
    throw new Error(
      `File exceeds the ${FILE_TRANSFER_MAX_BYTES}-byte transfer limit.`,
    );
  }
  if (/\p{Cc}/u.test(filename)) {
    throw new Error('Invalid download filename.');
  }
  const dir = downloadsDir();
  const privateDir = !process.env.BROWSERLESS_DOWNLOAD_DIR;
  const fileId = randomBytes(16).toString('hex');
  const id = tagId(fileId);
  const safe = basename(filename) || 'download';
  // Keep the routing tag out of the disk path to preserve the filename budget.
  const path = join(dir, `${fileId}-${safe}`);
  let finish!: () => void;
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const pending = { sessionId, cancelled: false, done };
  pendingWrites.add(pending);
  try {
    await mkdir(dir, { recursive: true, mode: privateDir ? 0o700 : undefined });
    if (privateDir && process.platform !== 'win32') {
      // Apply the mode to existing directories without following a symlink.
      const directory = await open(
        dir,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      try {
        await directory.chmod(0o700);
      } finally {
        await directory.close();
      }
    }
    await writeFile(path, data, privateDir ? { mode: 0o600 } : undefined);
    if (pending.cancelled) {
      throw new Error('MCP session ended before the download was saved.');
    }
  } catch (error) {
    await rm(path, { force: true }).catch(() => {});
    throw error;
  } finally {
    pendingWrites.delete(pending);
    finish();
  }

  const timer = setTimeout(() => dropEntry(entry), TTL_MS);
  timer.unref?.();

  const entry: StoreEntry = {
    id,
    path,
    filename: safe,
    mimeType,
    size: data.byteLength,
    expiresAt: Date.now() + TTL_MS,
    owner,
    sessionId,
    timer,
  };
  store.set(id, entry);
  return toRecord(entry);
};

// Resolve a handle (id, URI, or stored path) WITHOUT removing it. Used by
// uploadFile, which may reference the same file more than once.
export const getDownload = (
  handle: string,
  owner: DownloadOwner,
): StoredDownload | undefined => {
  const entry =
    store.get(idFromHandle(handle)) ??
    [...store.values()].find((r) => r.owner === owner && r.path === handle);
  if (entry && Date.now() >= entry.expiresAt) {
    dropEntry(entry);
    return undefined;
  }
  return entry?.owner === owner ? toRecord(entry) : undefined;
};

// Resolve a handle and remove it (single-use): entry, TTL timer, and bytes.
// Backs `GET /download/:id` so a download can only be fetched once.
export const consumeDownload = (
  handle: string,
  owner: DownloadOwner,
): StoredDownload | undefined => {
  const entry = store.get(idFromHandle(handle));
  if (!entry || entry.owner !== owner) return undefined;
  if (Date.now() >= entry.expiresAt) {
    dropEntry(entry);
    return undefined;
  }
  if (entry.timer) clearTimeout(entry.timer);
  store.delete(entry.id);
  return toRecord(entry);
};

/** Drop every file owned by an MCP session (called when the session ends). */
export const clearSession = (sessionId: string | undefined): void => {
  if (!sessionId) return;
  for (const pending of pendingWrites) {
    if (pending.sessionId === sessionId) pending.cancelled = true;
  }
  for (const entry of [...store.values()]) {
    if (entry.sessionId === sessionId) dropEntry(entry);
  }
};

/** Close the process-local download store before stdio exits. */
export async function closeDownloads(): Promise<void> {
  closing = true;
  const writes = [...pendingWrites];
  for (const pending of writes) pending.cancelled = true;
  for (const entry of store.values()) dropEntry(entry);
  await Promise.all([...writes.map(({ done }) => done), ...pendingRemovals]);
}
