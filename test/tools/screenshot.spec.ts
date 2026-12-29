import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FastMCP, UserError } from 'fastmcp';
import sinon from 'sinon';
import type { z } from 'zod';
import type { McpConfig } from '../../src/@types/types.js';
import { getConfig } from '../../src/config.js';
import { AnalyticsHelper } from '../../src/lib/analytics.js';
import { fileLinks } from '../../src/lib/view-store.js';
import { registerSurface } from '../../src/tools/register.js';
import { registerScreenshotTool } from '../../src/tools/screenshot.js';

const url = 'https://example.com';
const token = 'screenshot-test-token';
const cap = /\/files\/([\w-]{43})(?![\w-])/;
const viewport = {
  width: 1350,
  height: 940,
  deviceScaleFactor: 1,
  isMobile: false,
};
const png = (width = 100, height = 50, bytes = 64) => {
  const body = Buffer.alloc(bytes);
  Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(body);
  body.writeUInt32BE(width, 16);
  body.writeUInt32BE(height, 20);
  return body;
};
const jpeg = (marker: number, height: number) => {
  const body = Buffer.from(
    'ffd8ffe000040000ffc40008000800090000ffffffc0000b080000054601011100ffda',
    'hex',
  );
  body[21] = marker;
  body.writeUInt16BE(height, 25);
  return body;
};

describe('browserless_screenshot tool', () => {
  let fetchStub: sinon.SinonStub;

  beforeEach(() => {
    fetchStub = sinon.stub(globalThis, 'fetch');
  });
  afterEach(async () => {
    sinon.restore();
    await fileLinks.clear();
  });

  function register(
    overrides: Partial<McpConfig> = {},
    analytics?: AnalyticsHelper,
  ) {
    const server = new FastMCP({ name: 'test', version: '1.0.0' });
    const addTool = sinon.spy(server, 'addTool');
    registerSurface(
      server,
      {
        ...getConfig(),
        transport: 'httpStream',
        browserlessToken: token,
        browserlessApiUrl: 'https://api.example.com',
        mcpBaseUrl: 'https://mcp.example',
        complianceMode: false,
        maxRetries: 0,
        ...overrides,
      },
      analytics,
    );
    const tool = addTool.args
      .map(([entry]) => entry)
      .find(({ name }) => name === 'browserless_screenshot');
    assert.ok(tool, 'the screenshot tool is registered');
    const parameters = tool.parameters as z.ZodType;
    return {
      tool,
      call: async (args: Record<string, unknown> = { url }) =>
        (await tool.execute(parameters.parse(args), {
          reportProgress: async () => {},
        } as never)) as {
          content: {
            type: string;
            text?: string;
            resource?: { uri: string; mimeType: string; blob: string };
          }[];
        },
    };
  }

  function respond(body: Buffer | string, type = 'image/png', status = 200) {
    fetchStub.resolves(
      new Response(body, { status, headers: { 'Content-Type': type } }),
    );
  }

  for (const complianceMode of [false, true]) {
    it(`returns the PNG and a one-hour link (connector: ${complianceMode})`, async () => {
      const body = png();
      respond(body);
      const { content } = await register({ complianceMode }).call();
      assert.deepEqual(
        content.map((block) => block.type),
        ['text', 'resource'],
      );
      const text = content[0].text!;
      assert.match(
        text,
        /https:\/\/example\.com \(64 bytes, desktop, visible area, 100x50 px\)/,
      );
      assert.match(text, /1 hour, until \d{4}-\d\d-\d\dT/);
      assert.ok(
        text.includes(
          `https://mcp.example/mcp${complianceMode ? '/connector' : ''}/files/`,
        ),
      );
      const stored = fileLinks.get(cap.exec(text)![1]);
      assert.equal(stored?.mimeType, 'image/png');
      assert.equal(stored.filename, 'example.com.png');
      assert.deepEqual(await readFile(stored.path), body);
      assert.deepEqual(content[1].resource, {
        uri: 'browserless://screenshot/example.com.png',
        mimeType: 'image/png',
        blob: body.toString('base64'),
      });
      assert.ok(!JSON.stringify(content).includes(token));
      const [request, init] = fetchStub.firstCall.args;
      const endpoint = new URL(request);
      assert.equal(
        endpoint.origin + endpoint.pathname,
        'https://api.example.com/screenshot',
      );
      assert.equal(endpoint.searchParams.get('token'), token);
      assert.equal(init.method, 'POST');
      assert.equal(
        init.body,
        JSON.stringify({
          url,
          options: { type: 'png' },
          viewport,
          blockConsentModals: true,
        }),
      );
    });
  }

  it('captures a full-page JPEG using the mobile viewport and scrolling', async () => {
    const body = jpeg(0xc0, 5000);
    respond(body, 'image/jpeg');
    const { content } = await register().call({
      url,
      device: 'mobile',
      fullPage: true,
    });
    assert.match(content[0].text!, /mobile, full page, 1350x5000 px/);
    assert.deepEqual(content[1].resource, {
      uri: 'browserless://screenshot/example.com.jpg',
      mimeType: 'image/jpeg',
      blob: body.toString('base64'),
    });
    assert.equal(
      fetchStub.firstCall.args[1].body,
      JSON.stringify({
        url,
        options: { type: 'jpeg', quality: 80, fullPage: true },
        viewport: {
          width: 412,
          height: 823,
          deviceScaleFactor: 1.75,
          isMobile: true,
        },
        blockConsentModals: true,
        scrollPage: true,
      }),
    );
  });

  for (const [width, height, bytes, attached] of [
    [100, 50, 3_900_000, true],
    [100, 50, 3_900_001, false],
    [8000, 10, 64, true],
    [8001, 10, 64, false],
    [10, 8001, 64, false],
  ] as const) {
    it(`applies the attachment limits to ${width}x${height}, ${bytes} bytes`, async () => {
      respond(png(width, height, bytes));
      const { content } = await register().call();
      assert.match(content[0].text!, cap);
      assert.equal(content.length, attached ? 2 : 1);
      if (!attached) assert.match(content[0].text!, /too large to attach/);
    });
  }

  for (const fullPage of [false, true]) {
    it(`reads a reply labelled from the Accept header (full page: ${fullPage})`, async () => {
      // Open-source Browserless labels the image from the Accept header alone
      // and falls back to image/png when it is missing or a wildcard.
      const body = fullPage ? jpeg(0xc0, 5000) : png();
      fetchStub.callsFake(async (_request: string, init: RequestInit) => {
        const accept = new Headers(init.headers).get('accept');
        const type = !accept || accept.includes('*') ? 'image/png' : accept;
        return new Response(body, { headers: { 'Content-Type': type } });
      });
      const { content } = await register().call({ url, fullPage });
      assert.equal(
        content[1].resource?.mimeType,
        fullPage ? 'image/jpeg' : 'image/png',
      );
    });
  }

  it('returns a link only for an overlong progressive JPEG', async () => {
    respond(jpeg(0xc2, 8001), 'image/jpeg');
    const { content } = await register().call({ url, fullPage: true });
    assert.equal(content.length, 1);
    assert.match(content[0].text!, /1350x8001 px/);
    assert.match(content[0].text!, cap);
  });

  it('never stores a mislabelled or unreadable response', async () => {
    const put = sinon.spy(fileLinks, 'put');
    const { call } = register();
    for (const [body, type, fullPage] of [
      [png(), 'text/html', false],
      [png(), 'image/jpeg', false],
      [png(), 'image/png-extra', false],
      ['<html>', 'image/png', false],
      [png(0), 'image/png', false],
      [png().subarray(0, 12), 'image/png', false],
      [jpeg(0xc0, 5000).subarray(0, 26), 'image/jpeg', true],
      [Buffer.from('ffd8ffda0008', 'hex'), 'image/jpeg', true],
    ] as const) {
      respond(body, type);
      await assert.rejects(call({ url, fullPage }), {
        name: 'UserError',
        message: /not a readable image/,
      });
    }
    assert.equal(put.callCount, 0);
  });

  it('rejects requests outside its public schema before an upstream call', async () => {
    const { call } = register();
    for (const extra of [
      { url: 'file:///example' },
      { url: 'javascript:void(0)' },
      { device: 'tablet' },
      { fullPage: 'yes' },
      { html: '<p>' },
      { profile: 'x' },
      { selector: 'h1' },
      { type: 'webp' },
      { paperSize: 'a4' },
    ])
      await assert.rejects(call({ url, ...extra }));
    assert.equal(fetchStub.callCount, 0);
  });

  it('preserves the upstream refusal as a tool error', async () => {
    respond('Navigation is not allowed', 'text/plain', 403);
    await assert.rejects(
      register().call(),
      (err) =>
        err instanceof UserError && /status 403.*not allowed/.test(err.message),
    );
  });

  it('saves a local copy instead of a link over stdio', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'screenshot-test-'));
    const previous = process.env.BROWSERLESS_DOWNLOAD_DIR;
    process.env.BROWSERLESS_DOWNLOAD_DIR = directory;
    try {
      const body = png();
      respond(body);
      const { content } = await register({ transport: 'stdio' }).call();
      const text = content[0].text!;
      assert.ok(!text.includes('/files/'));
      const path = /Saved to (.+); it is deleted after 15 minutes/.exec(
        text,
      )?.[1];
      assert.ok(path?.startsWith(`${directory}/`));
      assert.deepEqual(await readFile(path!), body);
      assert.equal(content[1].type, 'resource');
    } finally {
      if (previous === undefined) delete process.env.BROWSERLESS_DOWNLOAD_DIR;
      else process.env.BROWSERLESS_DOWNLOAD_DIR = previous;
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('returns an error when an oversized attachment also cannot be linked', async () => {
    const analytics = new AnalyticsHelper(false);
    const fire = sinon.stub(analytics, 'fireToolRequest');
    respond(png(8001));
    await assert.rejects(
      register({ mcpBaseUrl: 'http://example.com' }, analytics).call(),
      /too large to attach.*no public address/,
    );
    assert.equal(fire.lastCall.args[2].error_code, 'RESPONSE_TOO_LARGE');
    sinon.stub(fileLinks, 'put').resolves(undefined);
    respond(png(8001));
    await assert.rejects(
      register({}, analytics).call(),
      /too large to attach.*couldn't store/,
    );
    assert.equal(fire.lastCall.args[2].error_code, 'SERVER_ERROR');
    respond(png());
    const { content } = await register().call();
    assert.match(content[0].text!, /couldn't store the screenshot/);
    assert.equal(content[1].type, 'resource');
  });

  it('refuses a file over the transfer limit', async () => {
    respond(png(100, 50, 50 * 1024 * 1024 + 1));
    await assert.rejects(register().call(), /over the 50 MB limit/);
  });

  it('attaches a small image without a link when the server has no public address', async () => {
    const put = sinon.spy(fileLinks, 'put');
    respond(png());
    const { content } = await register({
      mcpBaseUrl: 'http://example.com',
    }).call();
    assert.deepEqual(
      content.map((block) => block.type),
      ['text', 'resource'],
    );
    assert.doesNotMatch(content[0].text!, /\/files\//);
    assert.equal(put.callCount, 0);
  });

  it('reports an upstream 400 as a tool error', async () => {
    respond(
      'One of "url" or "html" properties are required.',
      'text/plain',
      400,
    );
    await assert.rejects(register().call(), {
      name: 'UserError',
      message: /Screenshot failed \(status 400\)/,
    });
  });

  it('reports bounded codes for HTTP, invalid image, and transfer failures', async () => {
    const analytics = new AnalyticsHelper(false);
    const fire = sinon.stub(analytics, 'fireToolRequest');
    const { call } = register({}, analytics);
    for (const [body, type, status, code] of [
      ['body-sentinel', 'text/plain', 429, 'RATE_LIMITED'],
      ['body-sentinel', 'image/png', 200, 'INVALID_RESPONSE'],
      [
        png(100, 50, 50 * 1024 * 1024 + 1),
        'image/png',
        200,
        'RESPONSE_TOO_LARGE',
      ],
    ] as const) {
      respond(body, type, status);
      await assert.rejects(call(), UserError);
      const props = fire.lastCall.args[2];
      assert.equal(props.success, false);
      assert.equal(props.error_code, code);
      assert.ok(!JSON.stringify(props).includes('body-sentinel'));
    }
  });

  it('stores nothing when the upstream fails with a server error', async () => {
    const put = sinon.spy(fileLinks, 'put');
    respond('Internal error', 'text/plain', 500);
    await assert.rejects(register().call());
    assert.equal(put.callCount, 0);
  });

  it('keeps the token out of the tool analytics properties', async () => {
    respond(png());
    const server = new FastMCP({ name: 'test', version: '1.0.0' });
    const addTool = sinon.spy(server, 'addTool');
    const analytics = new AnalyticsHelper(false);
    const fire = sinon.stub(analytics, 'fireToolRequest');
    registerScreenshotTool(
      server,
      {
        ...getConfig(),
        transport: 'httpStream',
        browserlessToken: token,
        browserlessApiUrl: 'https://api.example.com',
        mcpBaseUrl: 'https://mcp.example',
        maxRetries: 0,
      },
      analytics,
    );
    const tool = addTool.firstCall.args[0];
    await tool.execute((tool.parameters as z.ZodType).parse({ url }), {
      reportProgress: async () => {},
    } as never);
    const props = fire.firstCall.args[2] as Record<string, unknown>;
    assert.equal(props.url, url);
    assert.ok(!JSON.stringify(props).includes(token));
  });

  it('builds a safe file name from any host name', async () => {
    respond(png());
    const { content } = await register().call({ url: 'http://[::1]:8080/a' });
    const name = content[1].resource!.uri.slice(
      'browserless://screenshot/'.length,
    );
    assert.match(name, /^[A-Za-z0-9._-]+\.png$/);
    assert.equal(fileLinks.get(cap.exec(content[0].text!)![1])?.filename, name);
  });
});
