import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { gzip } from 'node:zlib';
import { promisify } from 'node:util';
import { UserError } from 'fastmcp';
import type { ContentResult } from 'fastmcp';
import type { ReplayArtifact } from './session-replay-artifact.js';
import type { MediaInput } from './agent-media.js';
import { tagId } from './owner.js';
import { LogPayloadSchema, LOG_PAGE_MAX_BYTES } from './log-view-schemas.js';
import {
  AGENT_RUN_VIEW_MAX_BYTES,
  AgentRunPayloadSchema,
  agentRunSummaryLine,
  type AgentRunSummary,
} from './agent-run-view.js';
import {
  ReplayPayloadSchema,
  ShowOutputSchema,
  VIEW_CHUNK_MAX_BYTES,
  VIEW_DATA_MAX_BYTES,
  VIEW_RESULT_MAX_BYTES,
  VIEW_UNAVAILABLE,
  type PreparedView,
} from './view-schemas.js';

export { VIEW_UNAVAILABLE } from './view-schemas.js';
export const VIEW_TTL_MS = 15 * 60 * 1000;
const MAX_VIEWS_PER_OWNER = 4;
const MAX_VIEWS = 64;
const PAGE_BYTES = 72 * 1024; // 96 KiB base64, leaving room for the result envelope.
const gzipAsync = promisify(gzip);
type Encoding = 'identity' | 'gzip';
type StoredMedia = Omit<MediaInput, 'body'> & {
  id: string;
  capability: string;
  path: string;
  bytes: number;
};

const previewRoot = join(tmpdir(), 'browserless-mcp-previews');
let directoryReady: Promise<void> | undefined;
function prepareDirectory() {
  return (directoryReady ??= (async () => {
    await mkdir(previewRoot, { recursive: true, mode: 0o700 });
    for (const entry of await readdir(previewRoot, { withFileTypes: true })) {
      if (
        !entry.isDirectory() ||
        !/^\d+-(?:view|file)_[a-f0-9-]+$/.test(entry.name)
      )
        continue;
      const pid = Number(entry.name.split('-')[0]);
      let stale = pid === process.pid;
      if (!stale) {
        try {
          process.kill(pid, 0);
        } catch (error) {
          stale = (error as NodeJS.ErrnoException).code === 'ESRCH';
        }
      }
      if (stale)
        await rm(join(previewRoot, entry.name), {
          recursive: true,
          force: true,
        });
    }
  })().catch((error) => {
    directoryReady = undefined;
    throw error;
  }));
}

interface StoredView {
  prepared: PreparedView;
  owner: string;
  sessionId: string;
  expires: number;
  json: Buffer;
  gzip?: Buffer;
  gzipPromise?: Promise<void>;
  cursors: Partial<Record<Encoding, string[]>>;
  timer: ReturnType<typeof setTimeout>;
  media?: StoredMedia[];
  directory?: string;
  writes?: Promise<void>;
  ready?: boolean;
}

const viewBytes = (view: StoredView) =>
  view.json.length +
  (view.gzip?.length ?? 0) +
  (view.media?.reduce((total, asset) => total + asset.bytes, 0) ?? 0);
type Share = { count: number; bytes: number; refs: string[] };

export class ViewStore {
  private views = new Map<string, StoredView>();
  private bytes = 0;
  private capabilities = new Map<string, string>();
  private deletions = Promise.resolve();

  // ponytail: process-local snapshots; verify single-process routing or use shared storage before scaling.
  constructor(
    private options: {
      now?: () => number;
      maxEntries?: number;
      maxBytes?: number;
    } = {},
  ) {}

  private now() {
    return this.options.now?.() ?? Date.now();
  }

  private drop(ref: string) {
    const view = this.views.get(ref);
    if (!view) return;
    clearTimeout(view.timer);
    const bytes = viewBytes(view);
    this.bytes -= bytes;
    this.views.delete(ref);
    if (view.media) {
      for (const asset of view.media)
        this.capabilities.delete(asset.capability);
      const deletion = (view.writes ?? Promise.resolve())
        .catch(() => {})
        .then(() => rm(view.directory!, { recursive: true, force: true }))
        .catch(() => {
          // Keep failed-deletion media bytes reserved until restart cleanup.
          this.bytes += bytes - view.json.length - (view.gzip?.length ?? 0);
        });
      this.deletions = Promise.all([this.deletions, deletion]).then(() => {});
      return deletion;
    }
    return undefined;
  }

  async prepareMedia(
    owner: string,
    inputs: MediaInput[],
    deadline = Infinity,
  ): Promise<PreparedView | undefined> {
    const total = inputs.length;
    inputs = inputs.slice(0, 12);
    if (
      !inputs.length ||
      inputs.some(
        (item) => !item.body.length || item.body.length > VIEW_DATA_MAX_BYTES,
      )
    )
      return;
    const now = this.now();
    const expires = Math.min(now + VIEW_TTL_MS, deadline);
    if (!(expires > now)) return;
    const ref = `view_${randomUUID()}`;
    const directory = join(previewRoot, `${process.pid}-${ref}`);
    const media: StoredMedia[] = inputs.map((item) => {
      const id = randomUUID();
      return {
        type: item.type,
        mimeType: item.mimeType,
        label: item.label.slice(0, 128),
        rationale: item.rationale.slice(0, 500),
        commandIndex: item.commandIndex,
        ...(item.website ? { website: item.website.slice(0, 256) } : {}),
        ...(item.width ? { width: item.width } : {}),
        ...(item.height ? { height: item.height } : {}),
        id,
        path: join(directory, id),
        bytes: item.body.length,
        capability: tagId(randomBytes(32).toString('base64url')),
      };
    });
    const imageCount = media.filter((item) => item.type === 'image').length,
      videoCount = media.length - imageCount;
    const sites = new Set(media.map((item) => item.website));
    const website = sites.size === 1 ? media[0].website : undefined;
    const counts = [
      imageCount
        ? `${imageCount} screenshot${imageCount === 1 ? '' : 's'}`
        : '',
      videoCount ? `${videoCount} recording${videoCount === 1 ? '' : 's'}` : '',
    ]
      .filter(Boolean)
      .join(' and ');
    const prepared: PreparedView = {
      viewRef: ref,
      kind: 'agent-media',
      summary: `${counts} from this call.${total > media.length ? ` Showing the first ${media.length} of ${total} captures.` : ''}`,
      expiresAt: new Date(expires).toISOString(),
      data: { ...(website ? { website } : {}), imageCount, videoCount },
    };
    const json = Buffer.from(
      JSON.stringify({
        artifacts: media.map(
          ({ path: _path, capability: _cap, ...item }) => item,
        ),
      }),
    );
    const needed =
      json.length + media.reduce((total, item) => total + item.bytes, 0);
    if (!this.room(needed, owner)) return;
    const timer = setTimeout(() => this.drop(ref), expires - now);
    timer.unref?.();
    const view: StoredView = {
      prepared,
      owner,
      sessionId: '',
      expires,
      json,
      timer,
      cursors: {},
      media,
      directory,
      ready: false,
    };
    this.bytes += needed;
    this.views.set(ref, view);
    view.writes = (async () => {
      // Capture the current deletions before yielding; later ones may wait on this write.
      await this.deletions;
      if (this.views.get(ref) !== view) return;
      await prepareDirectory();
      await mkdir(directory, { mode: 0o700 });
      for (const [index, item] of inputs.entries())
        await writeFile(media[index].path, item.body, {
          mode: 0o600,
          flag: 'wx',
        });
    })();
    try {
      await view.writes;
      if (this.views.get(ref) !== view || expires <= this.now()) {
        this.drop(ref);
        return;
      }
      view.ready = true;
      for (const item of media) this.capabilities.set(item.capability, ref);
      return structuredClone(prepared);
    } catch {
      this.drop(ref);
      return;
    }
  }

  preview(capability: string): (StoredMedia & { expires: number }) | undefined {
    const ref = this.capabilities.get(capability),
      view = ref && this.views.get(ref);
    if (!view || view.expires <= this.now()) {
      if (ref) this.drop(ref);
      return;
    }
    const asset = view.media?.find((item) => item.capability === capability);
    return asset && { ...asset, expires: view.expires };
  }

  private room(extra: number, owner: string, keep?: string): boolean {
    for (const [ref, view] of this.views) {
      if (view.expires <= this.now()) this.drop(ref);
    }
    const maxBytes = this.options.maxBytes ?? 128 * 1024 * 1024;
    if (extra > maxBytes) return false;
    const maxEntries = this.options.maxEntries ?? MAX_VIEWS;
    let bytes = this.bytes + extra;
    let count = this.views.size + (keep ? 0 : 1);
    const own: Share = { count: keep ? 0 : 1, bytes: extra, refs: [] };
    // Requester wins ties, then owners in order of their oldest stored view.
    const shares = new Map([[owner, own]]);
    for (const [ref, view] of this.views) {
      const share = shares.get(view.owner) ?? { count: 0, bytes: 0, refs: [] };
      share.count++;
      share.bytes += viewBytes(view);
      if (ref !== keep) share.refs.push(ref);
      shares.set(view.owner, share);
    }

    const victims: string[] = [];
    while (
      bytes > maxBytes ||
      (!keep && (count > maxEntries || own.count > MAX_VIEWS_PER_OWNER))
    ) {
      const unit = bytes > maxBytes ? 'bytes' : 'count';
      let largest: Share | undefined;
      if (!keep && own.count > MAX_VIEWS_PER_OWNER) largest = own;
      else {
        for (const share of shares.values())
          if (
            share.refs.length &&
            (largest ? share[unit] > largest[unit] : share[unit] >= own[unit])
          )
            largest = share;
      }
      const ref = largest?.refs.shift();
      if (!largest || !ref) return false;
      const size = viewBytes(this.views.get(ref)!);
      largest.count--;
      largest.bytes -= size;
      count--;
      bytes -= size;
      victims.push(ref);
    }
    for (const ref of victims) this.drop(ref);
    return true;
  }

  prepareSnapshot(
    owner: string,
    kind: 'usage' | 'active-sessions',
    summary: string,
    data: unknown,
  ): PreparedView | undefined {
    const viewRef = `view_${randomUUID()}`;
    const expires = this.now() + VIEW_TTL_MS;
    const parsed = ShowOutputSchema.safeParse({
      viewRef,
      kind,
      summary,
      data,
      expiresAt: new Date(expires).toISOString(),
    });
    if (!parsed.success) return;
    const json = Buffer.from(JSON.stringify(parsed.data));
    if (
      json.length > VIEW_RESULT_MAX_BYTES / 2 ||
      !this.room(json.length, owner)
    )
      return;
    const timer = setTimeout(() => this.drop(viewRef), VIEW_TTL_MS);
    timer.unref?.();
    this.views.set(viewRef, {
      prepared: parsed.data,
      owner,
      sessionId: '',
      expires,
      json,
      timer,
      cursors: {},
    });
    this.bytes += json.length;
    return structuredClone(parsed.data);
  }

  prepare(owner: string, artifact: ReplayArtifact): PreparedView | undefined {
    if (!ReplayPayloadSchema.safeParse(artifact).success) return undefined;
    const json = Buffer.from(JSON.stringify(artifact));
    if (json.length > VIEW_DATA_MAX_BYTES || !this.room(json.length, owner))
      return undefined;
    const events = artifact.events as Array<{ timestamp: number }>;
    const duration = Math.max(
      0,
      events.at(-1)!.timestamp - events[0].timestamp,
    );
    let website: string | undefined;
    try {
      website = new URL(artifact.website ?? '').hostname.slice(0, 256);
    } catch {
      /* A recording need not have a URL. */
    }
    const viewRef = `view_${randomUUID()}`;
    const expires = this.now() + VIEW_TTL_MS;
    const prepared: PreparedView = {
      viewRef,
      kind: 'replay',
      summary: `Session replay${website ? ` for ${website}` : ''}: ${Math.round(duration / 1000)} seconds.`,
      expiresAt: new Date(expires).toISOString(),
      data: {
        ...(website ? { website } : {}),
        duration,
        eventCount: events.length,
      },
    };
    const timer = setTimeout(() => this.drop(viewRef), VIEW_TTL_MS);
    timer.unref?.();
    this.views.set(viewRef, {
      prepared,
      owner,
      sessionId: artifact.sessionId,
      expires,
      json,
      timer,
      cursors: {},
    });
    this.bytes += json.length;
    return structuredClone(prepared);
  }

  prepareLogs(owner: string, rawPayload: unknown): PreparedView | undefined {
    const parsed = LogPayloadSchema.safeParse(rawPayload);
    if (!parsed.success) return;
    const json = Buffer.from(JSON.stringify(parsed.data));
    if (json.length > LOG_PAGE_MAX_BYTES || !this.room(json.length, owner))
      return;
    const now = this.now();
    const expires = now + VIEW_TTL_MS;
    const viewRef = `view_${randomUUID()}`;
    const prepared: PreparedView = {
      viewRef,
      kind: 'request-logs',
      summary: `Request log explorer: ${parsed.data.entries.length} entries.`,
      expiresAt: new Date(expires).toISOString(),
      data: {
        fetchedAt: new Date(now).toISOString(),
        entryCount: parsed.data.entries.length,
        hasMore: Boolean(parsed.data.nextCursor),
      },
    };
    const timer = setTimeout(() => this.drop(viewRef), VIEW_TTL_MS);
    timer.unref?.();
    this.views.set(viewRef, {
      prepared,
      owner,
      sessionId: '',
      expires,
      json,
      timer,
      cursors: {},
    });
    this.bytes += json.length;
    return structuredClone(prepared);
  }

  prepareAgentRun(
    owner: string,
    summary: AgentRunSummary,
    rawPayload: unknown,
  ): PreparedView | undefined {
    const parsed = AgentRunPayloadSchema.safeParse(rawPayload);
    if (!parsed.success) return;
    const now = this.now();
    const expires = Math.min(
      now + VIEW_TTL_MS,
      summary.runExpiresAt ? Date.parse(summary.runExpiresAt) : Infinity,
    );
    if (!(expires > now)) return;
    const json = Buffer.from(JSON.stringify(parsed.data));
    if (
      json.length > AGENT_RUN_VIEW_MAX_BYTES ||
      !this.room(json.length, owner)
    )
      return;
    const viewRef = `view_${randomUUID()}`;
    const prepared: PreparedView = {
      viewRef,
      kind: 'agent-run',
      summary: agentRunSummaryLine(summary),
      expiresAt: new Date(expires).toISOString(),
      data: summary,
    };
    const timer = setTimeout(() => this.drop(viewRef), expires - now);
    timer.unref?.();
    this.views.set(viewRef, {
      prepared,
      owner,
      sessionId: '',
      expires,
      json,
      timer,
      cursors: {},
    });
    this.bytes += json.length;
    return structuredClone(prepared);
  }

  require(ref: string, owner: string): StoredView {
    const view = this.views.get(ref);
    if (view && view.expires <= this.now()) this.drop(ref);
    if (
      !view ||
      view.ready === false ||
      view.owner !== owner ||
      view.expires <= this.now()
    )
      throw new UserError(VIEW_UNAVAILABLE);
    return view;
  }

  show(ref: string, owner: string, origin?: string): ContentResult {
    const view = this.require(ref, owner);
    if (
      view.prepared.kind === 'request-logs' ||
      view.prepared.kind === 'agent-run'
    )
      return {
        content: [{ type: 'text', text: view.prepared.summary }],
        structuredContent: structuredClone(view.prepared),
        _meta: { payload: JSON.parse(view.json.toString('utf8')) },
      };
    if (['usage', 'active-sessions'].includes(view.prepared.kind))
      return {
        content: [{ type: 'text', text: view.prepared.summary }],
        structuredContent: structuredClone(view.prepared),
      };
    if (view.media) {
      if (!origin) throw new UserError(VIEW_UNAVAILABLE);
      const payload = JSON.parse(view.json.toString('utf8'));
      payload.mediaOrigin = origin;
      payload.artifacts = payload.artifacts.map((item: { id: string }) => {
        const asset = view.media!.find((asset) => asset.id === item.id)!;
        const previewUrl = `${origin}/preview/${asset.capability}`;
        return { ...item, previewUrl, saveUrl: `${previewUrl}?download=1` };
      });
      const result: ContentResult = {
        content: [{ type: 'text', text: view.prepared.summary }],
        structuredContent: structuredClone(view.prepared),
        _meta: { payload },
      };
      if (Buffer.byteLength(JSON.stringify(result)) > VIEW_RESULT_MAX_BYTES)
        throw new UserError(VIEW_UNAVAILABLE);
      return result;
    }
    const result: ContentResult = {
      content: [{ type: 'text', text: view.prepared.summary }],
      structuredContent: structuredClone(view.prepared),
      _meta: { payload: null },
    };
    // Replace the four bytes of `null` with the already serialized recording.
    if (
      Buffer.byteLength(JSON.stringify(result)) - 4 + view.json.length >
      VIEW_RESULT_MAX_BYTES
    ) {
      result._meta = {
        source: {
          viewRef: ref,
          bytes: view.json.length,
          encoding: 'base64-json',
        },
      };
    } else {
      result._meta = { payload: JSON.parse(view.json.toString('utf8')) };
    }
    return result;
  }

  async read(
    ref: string,
    owner: string,
    encoding: Encoding,
    cursor?: string,
  ): Promise<ContentResult> {
    const view = this.require(ref, owner);
    if (view.prepared.kind !== 'replay') throw new UserError(VIEW_UNAVAILABLE);
    if (encoding === 'gzip' && !view.gzip) {
      await (view.gzipPromise ??= gzipAsync(view.json)
        .then((compressed) => {
          this.require(ref, owner);
          if (!this.room(compressed.length, owner, ref))
            throw new UserError(VIEW_UNAVAILABLE);
          this.require(ref, owner);
          view.gzip = compressed;
          this.bytes += compressed.length;
        })
        .finally(() => {
          view.gzipPromise = undefined;
        }));
      this.require(ref, owner);
    }
    const bytes = encoding === 'gzip' ? view.gzip! : view.json;
    const cursors = (view.cursors[encoding] ??= Array.from(
      { length: Math.ceil(bytes.length / PAGE_BYTES) },
      () => randomUUID(),
    ));
    const page = cursor ? cursors.indexOf(cursor) : 0;
    if (page < 0) throw new UserError(VIEW_UNAVAILABLE);
    const nextCursor = cursors[page + 1];
    const result: ContentResult = {
      content: [],
      structuredContent: {
        complete: !nextCursor,
        ...(nextCursor ? { nextCursor } : {}),
      },
      _meta: {
        encoding: encoding === 'gzip' ? 'base64-gzip-json' : 'base64-json',
        totalChars: Math.ceil(bytes.length / 3) * 4,
        data: bytes
          .subarray(page * PAGE_BYTES, (page + 1) * PAGE_BYTES)
          .toString('base64'),
      },
    };
    if (Buffer.byteLength(JSON.stringify(result)) > VIEW_CHUNK_MAX_BYTES)
      throw new UserError(VIEW_UNAVAILABLE);
    return result;
  }

  clear() {
    for (const ref of this.views.keys()) this.drop(ref);
    return this.deletions;
  }
}

export const replayViews = new ViewStore();

export const FILE_LINK_TTL_MS = 60 * 60 * 1000;

export interface StoredFile {
  mimeType: string;
  filename: string;
  path: string;
  bytes: number;
  expires: number;
}

interface FileLinkEntry extends StoredFile {
  owner: string;
  directory: string;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Files served at an unguessable link until they expire. Entries belong to
 * the caller, not the MCP session, so a link outlives the session that made it.
 */
export class FileLinkStore {
  private entries = new Map<string, FileLinkEntry>();
  private bytes = 0;
  private pending = 0;

  // ponytail: process-local files; links resolve only on the process that made them.
  constructor(
    private options: {
      ttlMs: number;
      maxPerOwner: number;
      maxBytes: number;
      maxEntries: number;
      now?: () => number;
    },
  ) {}

  private now() {
    return this.options.now?.() ?? Date.now();
  }

  private drop(capability: string): Promise<void> {
    const entry = this.entries.get(capability);
    if (!entry) return Promise.resolve();
    this.entries.delete(capability);
    clearTimeout(entry.timer);
    // Hold the disk reservation until the file is gone.
    return rm(entry.directory, { recursive: true, force: true }).then(
      () => {
        this.bytes -= entry.bytes;
      },
      () => {
        /* Keep failed-deletion bytes reserved until restart cleanup. */
      },
    );
  }

  async put(
    owner: string,
    file: { mimeType: string; filename: string; body: Buffer },
  ): Promise<{ capability: string; expires: number } | undefined> {
    for (const [capability, entry] of this.entries)
      if (entry.expires <= this.now()) void this.drop(capability);
    // The name becomes a path segment and a Content-Disposition value.
    if (
      !/^[A-Za-z0-9._-]+$/.test(file.filename) ||
      /^\.\.?$/.test(file.filename)
    )
      throw new Error(`Unsafe file name: ${JSON.stringify(file.filename)}`);
    const size = file.body.length;
    // Refuse before evicting, so a full store never costs a caller their links.
    if (
      this.bytes + size > this.options.maxBytes ||
      this.entries.size + this.pending >= this.options.maxEntries
    )
      return undefined;
    this.bytes += size;
    this.pending++;
    const directory = join(previewRoot, `${process.pid}-file_${randomUUID()}`);
    const path = join(directory, file.filename);
    try {
      await prepareDirectory();
      await mkdir(directory, { mode: 0o700 });
      await writeFile(path, file.body, { mode: 0o600, flag: 'wx' });
    } catch {
      // Like drop(), hold the reservation until the partial file is gone.
      await rm(directory, { recursive: true, force: true }).then(
        () => {
          this.bytes -= size;
        },
        () => {
          /* Keep failed-deletion bytes reserved until restart cleanup. */
        },
      );
      return undefined;
    } finally {
      this.pending--;
    }
    // Evict only once the new file is written, so a failed write costs nothing.
    const owned = [...this.entries].filter(
      ([, entry]) => entry.owner === owner,
    );
    for (const [capability] of owned.slice(
      0,
      Math.max(0, owned.length - this.options.maxPerOwner + 1),
    ))
      void this.drop(capability);
    const capability = tagId(randomBytes(32).toString('base64url'));
    const expires = this.now() + this.options.ttlMs;
    const timer = setTimeout(
      () => void this.drop(capability),
      this.options.ttlMs,
    );
    timer.unref();
    this.entries.set(capability, {
      mimeType: file.mimeType,
      filename: file.filename,
      path,
      bytes: size,
      expires,
      owner,
      directory,
      timer,
    });
    return { capability, expires };
  }

  get(capability: string): StoredFile | undefined {
    const entry = this.entries.get(capability);
    if (!entry) return undefined;
    if (entry.expires <= this.now()) {
      void this.drop(capability);
      return undefined;
    }
    const { mimeType, filename, path, bytes, expires } = entry;
    return { mimeType, filename, path, bytes, expires };
  }

  async clear(): Promise<void> {
    await Promise.all([...this.entries.keys()].map((key) => this.drop(key)));
  }
}

export const fileLinks = new FileLinkStore({
  ttlMs: FILE_LINK_TTL_MS,
  maxPerOwner: 20,
  maxBytes: 2 * 1024 ** 3,
  maxEntries: 10_000,
});
