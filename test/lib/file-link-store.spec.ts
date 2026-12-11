import assert from 'node:assert/strict';
import sinon from 'sinon';
import { execFile } from 'node:child_process';
import fs, {
  access,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
} from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import {
  FILE_LINK_TTL_MS,
  FileLinkStore,
  fileLinks,
} from '../../src/lib/view-store.js';

const pdf = (bytes: number) =>
  Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(bytes, 42)]).subarray(
    0,
    bytes,
  );
const previewRoot = join(tmpdir(), 'browserless-mcp-previews');
const file = (bytes: number) => ({
  mimeType: 'application/pdf',
  filename: 'example.com.pdf',
  body: pdf(bytes),
});

const gone = async (path: string) => {
  const deadline = Date.now() + 2000;
  for (;;) {
    try {
      await access(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    if (Date.now() > deadline) assert.fail(`${path} still exists`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

describe('file-link store', () => {
  let now: number;
  let stores: FileLinkStore[];
  const create = (
    options: Partial<{
      ttlMs: number;
      maxPerOwner: number;
      maxBytes: number;
      maxEntries: number;
    }> = {},
  ) => {
    const store = new FileLinkStore({
      ttlMs: 60_000,
      maxPerOwner: 20,
      maxBytes: 1024 * 1024,
      maxEntries: 100,
      now: () => now,
      ...options,
    });
    stores.push(store);
    return store;
  };

  beforeEach(() => {
    now = Date.now();
    stores = [];
  });
  afterEach(async () => {
    sinon.restore();
    syncBuiltinESMExports();
    await Promise.all(stores.map((store) => store.clear()));
  });

  it('exports the one-hour store used by the PDF tool', () => {
    assert.equal(FILE_LINK_TTL_MS, 60 * 60 * 1000);
    assert.ok(fileLinks instanceof FileLinkStore);
  });

  it('S1 stores a private file behind a 43-character capability', async () => {
    const store = create();
    const body = pdf(64);
    const stored = await store.put('a', {
      mimeType: 'application/pdf',
      filename: 'example.com.pdf',
      body,
    });
    assert.ok(stored);
    assert.match(stored.capability, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(stored.expires, now + 60_000);
    const entry = store.get(stored.capability);
    assert.ok(entry);
    assert.deepEqual(
      { ...entry, path: undefined },
      {
        mimeType: 'application/pdf',
        filename: 'example.com.pdf',
        path: undefined,
        bytes: 64,
        expires: now + 60_000,
      },
    );
    assert.equal(basename(entry.path), 'example.com.pdf');
    assert.deepEqual(await readFile(entry.path), body);
    assert.equal((await stat(entry.path)).mode & 0o777, 0o600);
    assert.equal((await stat(dirname(entry.path))).mode & 0o777, 0o700);
    assert.match(basename(dirname(entry.path)), /^\d+-file_[a-f0-9-]+$/);
  });

  it('S2 ends the earliest link once a caller exceeds their limit', async () => {
    const store = create({ maxPerOwner: 2 });
    const first = (await store.put('a', file(8)))!;
    const path = store.get(first.capability)!.path;
    const second = (await store.put('a', file(8)))!;
    const third = (await store.put('a', file(8)))!;
    assert.equal(store.get(first.capability), undefined);
    await gone(dirname(path));
    assert.ok(store.get(second.capability));
    assert.ok(store.get(third.capability));
  });

  it("S3 leaves other callers' links alone", async () => {
    const store = create({ maxPerOwner: 2 });
    const a1 = (await store.put('a', file(8)))!;
    const a2 = (await store.put('a', file(8)))!;
    assert.ok(await store.put('b', file(8)));
    assert.ok(store.get(a1.capability));
    assert.ok(store.get(a2.capability));
  });

  it('S4 refuses a file that would pass the byte limit', async () => {
    const store = create({ maxBytes: 10 });
    const first = (await store.put('a', file(6)))!;
    assert.equal(await store.put('b', file(6)), undefined);
    assert.ok(store.get(first.capability));
  });

  it('S5 refuses a file larger than the whole store without writing it', async () => {
    const store = create({ maxBytes: 10 });
    const mine = async () =>
      (await readdir(previewRoot).catch(() => [])).filter((name) =>
        name.startsWith(`${process.pid}-file_`),
      );
    const before = await mine();
    assert.equal(await store.put('a', file(11)), undefined);
    assert.deepEqual(await mine(), before);
  });

  it('S6 refuses a new entry once the store is full', async () => {
    const store = create({ maxEntries: 1 });
    const first = (await store.put('a', file(4)))!;
    assert.equal(await store.put('b', file(4)), undefined);
    assert.ok(store.get(first.capability));
  });

  it("S6b refuses before it evicts, so a full store keeps the caller's links", async () => {
    const store = create({ maxPerOwner: 2, maxBytes: 10 });
    const first = (await store.put('a', file(4)))!;
    const second = (await store.put('a', file(4)))!;
    assert.equal(await store.put('a', file(4)), undefined);
    assert.ok(store.get(first.capability));
    assert.ok(store.get(second.capability));
  });

  it('S7 expires links at their deadline and frees their bytes', async () => {
    const store = create({ maxBytes: 10 });
    const stored = (await store.put('a', file(10)))!;
    const path = store.get(stored.capability)!.path;
    now = stored.expires - 1;
    assert.ok(store.get(stored.capability));
    now = stored.expires;
    assert.equal(store.get(stored.capability), undefined);
    await gone(dirname(path));
    const deadline = Date.now() + 2000;
    let next: Awaited<ReturnType<FileLinkStore['put']>>;
    while (!(next = await store.put('a', file(10)))) {
      if (Date.now() > deadline) assert.fail('bytes were never released');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(store.get(next.capability));
  });

  it('S8 releases the reservation when the write fails', async () => {
    const store = create({ maxBytes: 10 });
    sinon.stub(fs, 'writeFile').rejects(new Error('disk full'));
    syncBuiltinESMExports();
    assert.equal(await store.put('a', file(10)), undefined);
    sinon.restore();
    syncBuiltinESMExports();
    assert.ok(await store.put('a', file(10)));
  });

  it('S8b keeps the reservation while a failed write cannot be removed', async () => {
    const store = create({ maxBytes: 10 });
    const made = sinon.spy(fs, 'mkdir');
    sinon.stub(fs, 'writeFile').rejects(new Error('disk full'));
    sinon.stub(fs, 'rm').rejects(new Error('busy'));
    syncBuiltinESMExports();
    assert.equal(await store.put('a', file(10)), undefined);
    const directory = made
      .getCalls()
      .map((call) => String(call.args[0]))
      .find((path) => basename(path).startsWith(`${process.pid}-file_`));
    sinon.restore();
    syncBuiltinESMExports();
    assert.equal(await store.put('a', file(1)), undefined);
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  it('S9 removes own-process and exited-process file directories on first use', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'file-link-startup-'));
    try {
      await promisify(execFile)(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
            import assert from 'node:assert/strict';
            import { access, mkdir } from 'node:fs/promises';
            import { tmpdir } from 'node:os';
            import { join } from 'node:path';
            const { FileLinkStore } = await import(process.argv[1]);
            const root = join(tmpdir(), 'browserless-mcp-previews');
            const own = join(root, process.pid + '-file_aaaaaaaa');
            const live = join(root, process.ppid + '-file_bbbbbbbb');
            const exited = join(root, '2147483647-file_cccccccc');
            assert.throws(() => process.kill(2147483647, 0), { code: 'ESRCH' });
            await Promise.all([own, live, exited].map(path => mkdir(path, { recursive: true })));
            const store = new FileLinkStore({ ttlMs: 60000, maxPerOwner: 20, maxBytes: 1024, maxEntries: 10 });
            assert.ok(await store.put('owner', { mimeType: 'application/pdf', filename: 'a.pdf', body: Buffer.from('%PDF-') }));
            await assert.rejects(access(own), { code: 'ENOENT' });
            await assert.rejects(access(exited), { code: 'ENOENT' });
            await access(live);
            await store.clear();
          `,
          new URL('../../src/lib/view-store.js', import.meta.url).href,
        ],
        {
          env: {
            ...process.env,
            TMPDIR: directory,
            TEMP: directory,
            TMP: directory,
          },
        },
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('clear() removes every stored file', async () => {
    const store = create();
    const stored = (await store.put('a', file(8)))!;
    const path = store.get(stored.capability)!.path;
    await store.clear();
    assert.equal(store.get(stored.capability), undefined);
    await assert.rejects(access(dirname(path)), { code: 'ENOENT' });
  });
});
