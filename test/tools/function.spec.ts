import { expect } from 'chai';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sinon from 'sinon';
import { FastMCP, UserError } from 'fastmcp';
import type { Content } from 'fastmcp';
import {
  FunctionParamsSchema,
  MAX_TEXT_RESPONSE_CHARS,
  formatFunctionContent,
  registerFunctionTool,
} from '../../src/tools/function.js';
import type { GenericApiResult } from '../../src/@types/types.js';
import type { McpConfig } from '../../src/@types/types.js';
import { AnalyticsHelper } from '../../src/lib/analytics.js';
import { FILE_TRANSFER_MAX_BYTES } from '../../src/lib/download-store.js';
import { fileLinks } from '../../src/lib/view-store.js';

const mockConfig: McpConfig = {
  browserlessToken: 'test-token',
  browserlessApiUrl: 'https://api.example.com',
  transport: 'stdio',
  port: 8080,
  requestTimeout: 30000,
  maxRetries: 0,
  cacheTtlMs: 0,
  analyticsEnabled: false,
  complianceMode: false,
  sqsRegion: 'us-east-1',
  oauthEnabled: false,
  oauthRegisterRateLimitPerHour: 300,
  supabaseUrl: '',
  supabaseOAuthClientId: '',
  supabaseOAuthClientSecret: '',
  supabaseServiceRoleKey: '',
  mcpBaseUrl: '',
  oauthAllowedRedirectUriPatterns: [],
};

const mockContext = {
  reportProgress: sinon.stub().resolves(),
  signal: new AbortController().signal,
  log: {
    debug: sinon.stub(),
    error: sinon.stub(),
    info: sinon.stub(),
    warn: sinon.stub(),
  },
  session: undefined,
  client: { version: undefined },
  streamContent: sinon.stub().resolves(),
  elicit: sinon.stub().resolves({ action: 'cancel' }),
};

describe('browserless_function tool', () => {
  let fetchStub: sinon.SinonStub;

  beforeEach(() => {
    fetchStub = sinon.stub(globalThis, 'fetch');
    mockContext.reportProgress.resetHistory();
  });

  afterEach(() => {
    sinon.restore();
  });

  function getToolExecute(server: FastMCP, config = mockConfig) {
    const addToolSpy = sinon.spy(server, 'addTool');
    registerFunctionTool(server, config);
    return addToolSpy.firstCall.args[0].execute;
  }

  it('registers the tool on the server', () => {
    const server = new FastMCP({ name: 'test', version: '0.1.0' });
    expect(() => registerFunctionTool(server, mockConfig)).to.not.throw();
  });

  it('drops the wrapper advice from the tool description', () => {
    const server = new FastMCP({ name: 'test', version: '0.1.0' });
    const addTool = sinon.spy(server, 'addTool');
    registerFunctionTool(server, mockConfig);
    const { description } = addTool.firstCall.args[0];
    expect(description).not.to.include('Return { data, type }');
    expect(description).not.to.include('to a real MIME');
    expect(description).not.to.include('set `type`');
  });

  it('gives the working method in the tool description', () => {
    const server = new FastMCP({ name: 'test', version: '0.1.0' });
    const addTool = sinon.spy(server, 'addTool');
    registerFunctionTool(server, mockConfig);
    const { description } = addTool.firstCall.args[0];
    expect(description).to.include('return await page.screenshot(');
    expect(description).to.include('NOT unwrapped');
    expect(description).to.include('Buffer');
    expect(description).to.include('200,000 characters');
    expect(description).to.include('link that works for one hour');
    expect(description).to.include('browserless_pdf');
  });

  it('describes direct byte returns and JSON text in the code parameter', () => {
    const { description } = FunctionParamsSchema.shape.code;
    expect(description).not.to.include('should return { data, type }');
    expect(description).to.include('page.screenshot()');
    expect(description).to.include('JSON text');
  });

  for (const [status, reason, source, category] of [
    [400, 'script_error', 'script', 'user_error'],
    [429, 'rate_limited', 'api', 'user_error'],
    [408, 'timeout', 'api', 'timeout'],
    [401, 'unauthorized', 'api', 'user_error'],
  ] as const) {
    it(`reports safe failure analytics for API status ${status}`, async () => {
      fetchStub.resolves(
        new Response('secret-body', {
          status,
          headers: { 'Content-Type': 'text/plain' },
        }),
      );
      const server = new FastMCP({ name: 'test', version: '0.1.0' });
      const addTool = sinon.spy(server, 'addTool');
      const analytics = new AnalyticsHelper(false);
      const fire = sinon.stub(analytics, 'fireToolRequest');
      registerFunctionTool(server, mockConfig, analytics);
      const err = await addTool.firstCall.args[0]
        .execute({ code: 'export default async () => ({})' }, mockContext)
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expect(err).to.be.instanceOf(UserError);
      const guidance =
        status === 429
          ? '\n\nUpgrade your Browserless plan for higher limits: https://www.browserless.io/pricing'
          : '';
      expect((err as Error).message).to.equal(
        `Function execution failed (status ${status}): secret-body${guidance}`,
      );
      expect(fire.calledOnce).to.be.true;
      const props = fire.firstCall.args[2];
      expect(props).to.include({
        success: false,
        ok: false,
        status_code: status,
        error_category: category,
        error_reason: reason,
        error_source: source,
        error_status_code: status,
        error_status_origin: 'api',
      });
      expect(JSON.stringify(props)).not.to.include('secret-body');
    });
  }

  it('does not attribute a local size-limit failure to the successful API response', async () => {
    fetchStub.resolves(
      new Response('x'.repeat(MAX_TEXT_RESPONSE_CHARS + 1), {
        status: 200,
        headers: { 'Content-Type': 'text/plain' },
      }),
    );
    const server = new FastMCP({ name: 'test', version: '0.1.0' });
    const addTool = sinon.spy(server, 'addTool');
    const analytics = new AnalyticsHelper(false);
    const fire = sinon.stub(analytics, 'fireToolRequest');
    registerFunctionTool(server, mockConfig, analytics);
    const err = await addTool.firstCall.args[0]
      .execute({ code: 'export default async () => ({})' }, mockContext)
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(err).to.be.instanceOf(UserError);
    expect((err as Error).message).to.include('exceeding the 200000-char');
    expect(fire.calledOnce).to.be.true;
    const props = fire.firstCall.args[2];
    expect(props).to.include({
      success: false,
      ok: true,
      status_code: 200,
      error_reason: 'response_too_large',
      error_source: 'script',
      error_code: 'RESPONSE_TOO_LARGE',
      error_category: 'user_error',
    });
    expect(props).not.to.have.property('error_status_code');
    expect(props).not.to.have.property('error_status_origin');
  });

  it('returns JSON text on successful function execution', async () => {
    const responseData = JSON.stringify({
      books: [{ title: 'A Light in the Attic' }],
    });
    fetchStub.resolves(
      new Response(responseData, {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const server = new FastMCP({ name: 'test', version: '0.1.0' });
    const execute = getToolExecute(server);

    const result = await execute(
      {
        code: 'export default async ({ page }) => { return { data: {}, type: "application/json" }; }',
      },
      mockContext,
    );

    const content = (result as { content: Content[] }).content;
    expect(content).to.be.an('array');
    expect(content.length).to.be.at.least(2);

    const mainContent = content[0] as { type: string; text: string };
    expect(mainContent.type).to.equal('text');
    expect(mainContent.text).to.include('books');

    const metadata = content[1] as { type: string; text: string };
    expect(metadata.text).to.include('Content-Type: application/json');
    expect(metadata.text).to.include('Status: 200');
  });

  it('sends code and context in the request body', async () => {
    fetchStub.resolves(
      new Response('{}', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const server = new FastMCP({ name: 'test', version: '0.1.0' });
    const execute = getToolExecute(server);

    await execute(
      {
        code: 'export default async ({ page, context }) => ({ data: context, type: "application/json" })',
        context: { pageNumber: 2 },
      },
      mockContext,
    );

    expect(fetchStub.calledOnce).to.be.true;
    const [url, options] = fetchStub.firstCall.args;
    expect(url).to.include('/function');
    expect(url).to.include('token=test-token');
    const body = JSON.parse(options.body);
    expect(body.code).to.include('context');
    expect(body.context).to.deep.equal({ pageNumber: 2 });
  });

  it('throws UserError on non-2xx response', async () => {
    fetchStub.resolves(
      new Response('Bad Request: code is required', {
        status: 400,
        headers: { 'Content-Type': 'text/plain' },
      }),
    );

    const server = new FastMCP({ name: 'test', version: '0.1.0' });
    const execute = getToolExecute(server);

    try {
      await execute({ code: '' }, mockContext);
      expect.fail('should have thrown');
    } catch (err) {
      expect(err).to.be.instanceOf(UserError);
      expect((err as Error).message).to.include('400');
    }
  });

  it('throws UserError when no token is provided', async () => {
    const noTokenConfig = { ...mockConfig, browserlessToken: undefined };
    const server = new FastMCP({ name: 'test', version: '0.1.0' });
    const addToolSpy = sinon.spy(server, 'addTool');
    registerFunctionTool(server, noTokenConfig);
    const execute = addToolSpy.firstCall.args[0].execute;

    try {
      await execute({ code: 'export default async () => ({})' }, mockContext);
      expect.fail('should have thrown');
    } catch (err) {
      expect(err).to.be.instanceOf(UserError);
      expect((err as Error).message).to.include('No Browserless API token');
    }
  });

  it('returns a PDF response as a resource block, not inline base64', async () => {
    const pdfBuffer = Buffer.from('fake-pdf-content');
    fetchStub.resolves(
      new Response(pdfBuffer, {
        status: 200,
        headers: { 'Content-Type': 'application/pdf' },
      }),
    );

    const server = new FastMCP({ name: 'test', version: '0.1.0' });
    const execute = getToolExecute(server);

    const result = await execute(
      { code: 'export default async ({ page }) => page.pdf()' },
      mockContext,
    );

    const content = (result as { content: Content[] }).content;
    const metadata = content[0] as Extract<Content, { type: 'text' }>;
    expect(metadata.text).to.include('Content-Type: application/pdf');
    // Crucially, the base64 must NOT be inlined as text — that was the old
    // bug that torched context.
    expect(metadata.text).to.not.include(pdfBuffer.toString('base64'));

    const resource = content[1] as Extract<Content, { type: 'resource' }>;
    expect(resource.type).to.equal('resource');
    expect(resource.resource.mimeType).to.equal('application/pdf');
    expect(resource.resource.blob).to.equal(pdfBuffer.toString('base64'));
    expect(resource.resource.uri).to.match(/\.pdf$/);
  });

  describe('inline file delivery', () => {
    let downloads: string;
    let previousDownloads: string | undefined;
    const body = Buffer.from('%PDF-1.4\nfixture');

    beforeEach(async () => {
      previousDownloads = process.env.BROWSERLESS_DOWNLOAD_DIR;
      downloads = await mkdtemp(join(tmpdir(), 'function-pdf-'));
      process.env.BROWSERLESS_DOWNLOAD_DIR = downloads;
    });

    afterEach(async () => {
      await fileLinks.clear();
      if (previousDownloads === undefined)
        delete process.env.BROWSERLESS_DOWNLOAD_DIR;
      else process.env.BROWSERLESS_DOWNLOAD_DIR = previousDownloads;
      await rm(downloads, { recursive: true, force: true });
    });

    async function call(
      config: Partial<McpConfig>,
      args: Record<string, unknown> = {},
      mime = 'application/pdf',
      bytes = body,
    ) {
      fetchStub.resolves(
        new Response(bytes, { headers: { 'Content-Type': mime } }),
      );
      const server = new FastMCP({ name: 'test', version: '0.1.0' });
      const execute = getToolExecute(server, { ...mockConfig, ...config });
      const { content } = (await execute(
        { code: 'export default async () => {}', ...args },
        mockContext,
      )) as { content: Content[] };
      const [metadata, attachment] = content;
      if (metadata.type !== 'text') throw new Error('Expected metadata');
      return { text: metadata.text, attachment };
    }

    const hosted = {
      transport: 'httpStream',
      mcpBaseUrl: 'https://mcp.example',
    } as const;
    it('adds a link even for a PDF larger than the standalone PDF attachment limit', async () => {
      const large = Buffer.alloc(1_000_001, 32);
      const { text, attachment } = await call(
        hosted,
        { toDisk: false },
        'application/pdf; charset=binary',
        large,
      );
      expect(text).to.match(
        /\nOpen or save it here .*: https:\/\/mcp\.example\/mcp\/files\/\S+$/,
      );
      expect(attachment).to.deep.equal({
        type: 'resource',
        resource: {
          uri: 'browserless://function/result.pdf',
          mimeType: 'application/pdf',
          blob: large.toString('base64'),
        },
      });
    });

    it('saves matching bytes over stdio and does not save a saved-profile PDF', async () => {
      const privateResult = await call({}, { profile: 'signed-in' });
      expect(privateResult.text).to.match(
        /may show signed-in content, so no link was created\.$/,
      );
      expect(await readdir(downloads)).to.deep.equal([]);
      const publicResult = await call({});
      const path = publicResult.text.match(
        /\nSaved to (.+); it is deleted after 15 minutes\.$/,
      )?.[1];
      expect(path).to.be.a('string');
      expect(await readFile(path!)).to.deep.equal(body);
    });

    it('does not offer a file link without a usable HTTP origin', async () => {
      const { text, attachment } = await call({
        ...hosted,
        mcpBaseUrl: 'http://example.com',
      });
      expect(text).to.match(
        /only attached to this reply, because this server has no public address for file links\.$/,
      );
      expect(attachment?.type).to.equal('resource');
    });

    for (const rejects of [false, true]) {
      it(`keeps the attachment when HTTP storage ${rejects ? 'throws' : 'is full'}`, async () => {
        const put = sinon.stub(fileLinks, 'put');
        if (rejects) put.rejects(new Error('unavailable'));
        else put.resolves(undefined);
        const { text, attachment } = await call(hosted);
        expect(text).to.match(
          /couldn't store the PDF for a link right now, so it is only attached to this reply\.$/,
        );
        expect(attachment?.type).to.equal('resource');
      });
    }

    it('keeps the attachment when the local download directory cannot be written', async () => {
      const { text } = await call({});
      const file = text.match(/\nSaved to (.+);/)?.[1];
      expect(file).to.be.a('string');
      process.env.BROWSERLESS_DOWNLOAD_DIR = file!;
      const response = await call({});
      expect(response.text).to.match(
        /couldn't store the PDF for a link right now/,
      );
      expect(response.attachment?.type).to.equal('resource');
    });

    it('does not store saved-profile PDFs, oversized PDFs, or ZIPs', async () => {
      const put = sinon.spy(fileLinks, 'put');
      const oversized = await call(
        hosted,
        {},
        'application/pdf',
        Buffer.alloc(FILE_TRANSFER_MAX_BYTES + 1),
      );
      expect(oversized.text).to.match(
        /only attached to this reply, because it is over the 50 MB limit\.$/,
      );
      expect(oversized.attachment?.type).to.equal('resource');
      const zip = await call(hosted, {}, 'application/zip');
      expect(zip.text).to.match(
        /This file is only attached to this reply; there is no link for it\.$/,
      );
      expect(zip.attachment).to.deep.equal({
        type: 'resource',
        resource: {
          uri: 'browserless://function/result.zip',
          mimeType: 'application/zip',
          blob: body.toString('base64'),
        },
      });
      expect(
        (await call(hosted, { profile: 'signed-in' })).attachment?.type,
      ).to.equal('resource');
      expect(put.called).to.equal(false);
    });
  });

  it('reports progress during execution', async () => {
    fetchStub.resolves(
      new Response('{}', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const server = new FastMCP({ name: 'test', version: '0.1.0' });
    const execute = getToolExecute(server);

    await execute({ code: 'export default async () => ({})' }, mockContext);

    expect(mockContext.reportProgress.calledTwice).to.be.true;
    expect(mockContext.reportProgress.firstCall.args[0]).to.deep.equal({
      progress: 0,
      total: 100,
    });
    expect(mockContext.reportProgress.secondCall.args[0]).to.deep.equal({
      progress: 100,
      total: 100,
    });
  });

  it('does not include profile in the outbound URL when omitted', async () => {
    fetchStub.resolves(
      new Response('{}', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const server = new FastMCP({ name: 'test', version: '0.1.0' });
    const execute = getToolExecute(server);

    await execute({ code: 'export default async () => ({})' }, mockContext);

    expect(fetchStub.calledOnce).to.be.true;
    const [url] = fetchStub.firstCall.args;
    expect(url).to.not.include('profile=');
  });

  it('forwards profile as a query parameter to /function', async () => {
    fetchStub.resolves(
      new Response('{}', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const server = new FastMCP({ name: 'test', version: '0.1.0' });
    const execute = getToolExecute(server);

    await execute(
      {
        code: 'export default async () => ({})',
        profile: 'my-login',
      },
      mockContext,
    );

    expect(fetchStub.calledOnce).to.be.true;
    const [url] = fetchStub.firstCall.args;
    expect(url).to.include('profile=my-login');
  });

  it('URL-encodes the profile name', async () => {
    fetchStub.resolves(
      new Response('{}', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const server = new FastMCP({ name: 'test', version: '0.1.0' });
    const execute = getToolExecute(server);

    await execute(
      {
        code: 'export default async () => ({})',
        profile: 'profile with spaces',
      },
      mockContext,
    );

    const [url] = fetchStub.firstCall.args;
    expect(url).to.include('profile=profile+with+spaces');
  });

  it('throws UserError when the profile does not exist', async () => {
    fetchStub.resolves(
      new Response(
        JSON.stringify({ error: 'Profile "missing" was not found' }),
        { status: 404, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const server = new FastMCP({ name: 'test', version: '0.1.0' });
    const execute = getToolExecute(server);

    try {
      await execute(
        {
          code: 'export default async () => ({})',
          profile: 'missing',
        },
        mockContext,
      );
      expect.fail('expected UserError');
    } catch (err) {
      expect(err).to.be.instanceOf(UserError);
      expect((err as Error).message).to.include('Profile "missing"');
      expect((err as Error).message).to.include('Browserless.saveProfile');
    }
  });
});

describe('formatFunctionContent', () => {
  const FAKE_BASE64 = 'Zm9vYmFy';

  const makeResponse = (
    overrides: Partial<GenericApiResult> = {},
  ): GenericApiResult => ({
    data: 'hello',
    contentType: 'text/plain',
    contentDisposition: null,
    statusCode: 200,
    ok: true,
    size: 5,
    isBinary: false,
    ...overrides,
  });

  it('promotes image/png to an image content block', () => {
    const content = formatFunctionContent(
      makeResponse({
        contentType: 'image/png',
        isBinary: true,
        data: FAKE_BASE64,
      }),
    );
    const image = content[1] as Extract<Content, { type: 'image' }>;
    expect(image.type).to.equal('image');
    expect(image.mimeType).to.equal('image/png');
    expect(image.data).to.equal(FAKE_BASE64);
  });

  it('promotes image/jpeg, normalizing charset parameters', () => {
    const content = formatFunctionContent(
      makeResponse({
        contentType: 'image/jpeg; charset=binary',
        isBinary: true,
        data: FAKE_BASE64,
      }),
    );
    const image = content[1] as Extract<Content, { type: 'image' }>;
    expect(image.mimeType).to.equal('image/jpeg');
  });

  it('promotes audio/mpeg to an audio content block', () => {
    const content = formatFunctionContent(
      makeResponse({
        contentType: 'audio/mpeg',
        isBinary: true,
        data: FAKE_BASE64,
      }),
    );
    const audio = content[1] as Extract<Content, { type: 'audio' }>;
    expect(audio.type).to.equal('audio');
    expect(audio.mimeType).to.equal('audio/mpeg');
  });

  it('emits a resource block for non-image/audio binaries', () => {
    const content = formatFunctionContent(
      makeResponse({
        contentType: 'application/zip',
        isBinary: true,
        data: FAKE_BASE64,
      }),
    );
    const resource = content[1] as Extract<Content, { type: 'resource' }>;
    expect(resource.type).to.equal('resource');
    expect(resource.resource.uri).to.match(/\.zip$/);
    expect(resource.resource.blob).to.equal(FAKE_BASE64);
  });

  it('throws UserError when text payload exceeds the cap', () => {
    const huge = 'a'.repeat(MAX_TEXT_RESPONSE_CHARS + 1);
    expect(() =>
      formatFunctionContent(makeResponse({ data: huge, size: huge.length })),
    ).to.throw(UserError, /exceeding the .* limit/);
  });

  it('gives the working method in the size error', () => {
    const huge = 'a'.repeat(MAX_TEXT_RESPONSE_CHARS + 1);
    try {
      formatFunctionContent(makeResponse({ data: huge, size: huge.length }));
      expect.fail('should have thrown');
    } catch (err) {
      expect(err).to.be.instanceOf(UserError);
      expect(err).to.have.property('code', 'RESPONSE_TOO_LARGE');
      expect((err as Error).message).not.to.match(/return \{ ?type:/);
      expect((err as Error).message).to.include('return the bytes directly');
      expect((err as Error).message).to.include('exceeding the 200000-char');
      expect((err as Error).message).to.include('toDisk: true');
    }
  });

  it('error message points to image/audio types as the fix', () => {
    const huge = 'a'.repeat(MAX_TEXT_RESPONSE_CHARS + 1);
    try {
      formatFunctionContent(makeResponse({ data: huge, size: huge.length }));
      expect.fail('should have thrown');
    } catch (err) {
      expect((err as Error).message).to.match(/image\/jpeg|image\/png/);
      expect((err as Error).message).to.include('application/pdf');
    }
  });

  it('passes text payloads under the cap through normally', () => {
    const content = formatFunctionContent(
      makeResponse({
        data: '{"books":[]}',
        contentType: 'application/json',
        size: 12,
      }),
    );
    const main = content[0] as Extract<Content, { type: 'text' }>;
    expect(main.text).to.equal('{"books":[]}');
    const meta = content[1] as Extract<Content, { type: 'text' }>;
    expect(meta.text).to.include('Content-Type: application/json');
  });
});
