import { expect } from 'chai';
import sinon from 'sinon';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FastMCP, UserError } from 'fastmcp';
import type { z } from 'zod';
import {
  PDF_ATTACH_MAX_BYTES,
  PDF_DESCRIPTION,
  registerPdfTool,
} from '../../src/tools/pdf.js';
import { fileLinks } from '../../src/lib/view-store.js';
import { FILE_TRANSFER_MAX_BYTES } from '../../src/lib/download-store.js';
import { AnalyticsHelper } from '../../src/lib/analytics.js';
import type { McpConfig } from '../../src/@types/types.js';

const TOKEN = 'pdf-secret-token-0123456789';
const baseConfig: McpConfig = {
  browserlessToken: TOKEN,
  browserlessApiUrl: 'https://api.example.com',
  transport: 'httpStream',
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
  mcpBaseUrl: 'https://mcp.example',
  oauthAllowedRedirectUriPatterns: [],
};

const context = {
  reportProgress: sinon.stub().resolves(),
  signal: new AbortController().signal,
  log: {
    debug: sinon.stub(),
    error: sinon.stub(),
    info: sinon.stub(),
    warn: sinon.stub(),
  },
  session: undefined,
  sessionId: 'pdf-session',
  client: { version: undefined },
  streamContent: sinon.stub().resolves(),
  elicit: sinon.stub().resolves({ action: 'cancel' }),
};

const pdfBytes = (bytes: number) => {
  const body = Buffer.alloc(bytes, 32);
  body.write('%PDF-1.4\n');
  return body;
};

type Block = {
  type: string;
  text?: string;
  resource?: { uri: string; mimeType: string; blob: string };
};

const CAP = /\/files\/([A-Za-z0-9_-]{43})\b/;

describe('browserless_pdf tool', () => {
  let fetchStub: sinon.SinonStub;
  let downloads: string;
  let previousDownloads: string | undefined;

  beforeEach(async () => {
    const fetch = sinon.stub(globalThis, 'fetch');
    fetch.callsFake(async () => new Response(null, { status: 404 }));
    fetchStub = fetch.withArgs(sinon.match(/\/pdf\?/));
    previousDownloads = process.env.BROWSERLESS_DOWNLOAD_DIR;
    downloads = await mkdtemp(join(tmpdir(), 'pdf-tool-'));
    process.env.BROWSERLESS_DOWNLOAD_DIR = downloads;
  });

  afterEach(async () => {
    sinon.restore();
    await fileLinks.clear();
    if (previousDownloads === undefined)
      delete process.env.BROWSERLESS_DOWNLOAD_DIR;
    else process.env.BROWSERLESS_DOWNLOAD_DIR = previousDownloads;
    await rm(downloads, { recursive: true, force: true });
  });

  function register(config: Partial<McpConfig> = {}) {
    const server = new FastMCP({ name: 'test', version: '0.1.0' });
    const addTool = sinon.spy(server, 'addTool');
    const analytics = new AnalyticsHelper(false);
    const fire = sinon.stub(analytics, 'fireToolRequest');
    registerPdfTool(server, { ...baseConfig, ...config }, analytics);
    const tool = addTool.firstCall.args[0];
    const parameters = tool.parameters as unknown as z.ZodType;
    return {
      tool,
      fire,
      parameters,
      call: async (params: Record<string, unknown>) =>
        (await tool.execute(parameters.parse(params), context as never)) as {
          content: Block[];
        },
    };
  }

  const respond = (
    body: Buffer | string,
    status = 200,
    type = 'application/pdf',
  ) =>
    fetchStub.resolves(
      new Response(body, { status, headers: { 'Content-Type': type } }),
    );

  const sentBody = () => JSON.parse(fetchStub.firstCall.args[1].body);

  it('P1 sends a fixed request body to /pdf with the token only in the query', async () => {
    respond(pdfBytes(1024));
    await register().call({ url: 'https://example.com' });
    expect(fetchStub.callCount).to.equal(1);
    const url = new URL(String(fetchStub.firstCall.args[0]));
    expect(url.origin).to.equal('https://api.example.com');
    expect(url.pathname).to.equal('/pdf');
    expect(url.searchParams.get('token')).to.equal(TOKEN);
    const raw = fetchStub.firstCall.args[1].body as string;
    expect(raw).to.equal(
      '{"url":"https://example.com","options":{"format":"letter","landscape":false},"blockConsentModals":true}',
    );
    expect(raw).not.to.contain(TOKEN);
  });

  it('P2 passes paper size and orientation', async () => {
    respond(pdfBytes(1024));
    await register().call({
      url: 'https://example.com',
      paperSize: 'a4',
      orientation: 'landscape',
    });
    expect(sentBody().options).to.deep.equal({ format: 'a4', landscape: true });
  });

  it('P3 replies with a one-hour link first and the PDF second', async () => {
    const body = pdfBytes(1024);
    respond(body);
    const { content } = await register().call({ url: 'https://example.com' });
    expect(content).to.have.length(2);
    const text = content[0].text!;
    expect(content[0].type).to.equal('text');
    expect(text).to.contain('https://example.com');
    expect(text).to.contain('1024 bytes, letter, portrait');
    expect(text).to.match(
      /https:\/\/mcp\.example\/mcp\/files\/[A-Za-z0-9_-]{43}/,
    );
    expect(text).to.match(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/);
    expect(content[1]).to.deep.include({ type: 'resource' });
    expect(content[1].resource).to.deep.include({
      uri: 'browserless://pdf/example.com.pdf',
      mimeType: 'application/pdf',
    });
    expect(Buffer.from(content[1].resource!.blob, 'base64')).to.deep.equal(
      body,
    );
    const stored = fileLinks.get(CAP.exec(text)![1])!;
    expect(await readFile(stored.path)).to.deep.equal(body);
  });

  it('P4 links through the connector path and keeps the file on the connector', async () => {
    respond(pdfBytes(1024));
    const { content } = await register({ complianceMode: true }).call({
      url: 'https://example.com',
    });
    expect(content.map((block) => block.type)).to.deep.equal([
      'text',
      'resource',
    ]);
    expect(content[0].text).to.match(
      /https:\/\/mcp\.example\/mcp\/connector\/files\/[A-Za-z0-9_-]{43}/,
    );
  });

  it('P5 attaches a PDF of exactly the attach limit', async () => {
    respond(pdfBytes(PDF_ATTACH_MAX_BYTES));
    const { content } = await register().call({ url: 'https://example.com' });
    expect(content.map((block) => block.type)).to.deep.equal([
      'text',
      'resource',
    ]);
    expect(content[0].text).not.to.contain('too large to attach');
  });

  it('P6 sends only the link for a PDF one byte over the attach limit', async () => {
    respond(pdfBytes(PDF_ATTACH_MAX_BYTES + 1));
    const { content } = await register().call({ url: 'https://example.com' });
    expect(content).to.have.length(1);
    expect(content[0].text).to.match(CAP);
    expect(content[0].text).to.contain('too large to attach');
    expect(content[0].text).to.contain('Use the link above.');
  });

  it('P7 refuses a PDF too large to attach when the server has no public address', async () => {
    respond(pdfBytes(PDF_ATTACH_MAX_BYTES + 1));
    const error = await register({
      mcpBaseUrl: 'http://example.com',
    })
      .call({ url: 'https://example.com' })
      .catch((e: unknown) => e);
    expect(error).to.be.instanceOf(UserError);
    expect((error as Error).message).to.equal(
      "The PDF is 1.0 MB, too large to attach, and this server has no public address for file links. Set MCP_BASE_URL to the server's https address.",
    );
  });

  it('P8 attaches the file without a link when the server has no public address', async () => {
    respond(pdfBytes(1024));
    const { content } = await register({
      mcpBaseUrl: 'http://example.com',
    }).call({ url: 'https://example.com' });
    expect(content.map((block) => block.type)).to.deep.equal([
      'text',
      'resource',
    ]);
    expect(content[0].text).not.to.match(CAP);
  });

  it('P9 attaches the file without a link when the store is full', async () => {
    respond(pdfBytes(1024));
    sinon.stub(fileLinks, 'put').resolves(undefined);
    const { content } = await register().call({ url: 'https://example.com' });
    expect(content.map((block) => block.type)).to.deep.equal([
      'text',
      'resource',
    ]);
    expect(content[0].text).not.to.match(CAP);
    expect(content[0].text).to.contain(
      "couldn't store the PDF for a link right now, so it is only attached",
    );
  });

  it('P9b reports an error when the store is full and the PDF is too large to attach', async () => {
    respond(pdfBytes(PDF_ATTACH_MAX_BYTES + 1));
    sinon.stub(fileLinks, 'put').resolves(undefined);
    const error = await register()
      .call({ url: 'https://example.com' })
      .catch((e: unknown) => e);
    expect(error).to.be.instanceOf(UserError);
    expect((error as Error).message).to.equal(
      "The PDF is 1.0 MB, too large to attach, and the server couldn't store it for a link right now. Try again later.",
    );
  });

  it('P10 refuses a PDF over the 50 MB transfer limit', async () => {
    respond(pdfBytes(FILE_TRANSFER_MAX_BYTES + 1));
    const error = await register()
      .call({ url: 'https://example.com' })
      .catch((e: unknown) => e);
    expect(error).to.be.instanceOf(UserError);
    expect((error as Error).message).to.contain('50 MB');
  });

  it('P11 saves a local file over stdio instead of making a link', async () => {
    const body = pdfBytes(2048);
    respond(body);
    const { content } = await register({ transport: 'stdio' }).call({
      url: 'https://example.com',
    });
    expect(content.map((block) => block.type)).to.deep.equal([
      'text',
      'resource',
    ]);
    const text = content[0].text!;
    expect(text).not.to.contain('/files/');
    const path = /Saved to (\S+);/.exec(text)![1];
    expect(path.startsWith(downloads)).to.equal(true);
    expect(await readFile(path)).to.deep.equal(body);
  });

  it('P12 reports a refused address as a tool error', async () => {
    respond(
      'Navigation to "http://169.254.169.254/" is not allowed',
      403,
      'text/plain',
    );
    const error = await register()
      .call({ url: 'http://169.254.169.254/' })
      .catch((e: unknown) => e);
    expect(error).to.be.instanceOf(UserError);
    expect((error as Error).message).to.contain('status 403');
    expect((error as Error).message).to.contain(
      'Navigation to "http://169.254.169.254/" is not allowed',
    );
  });

  it('P13 reports a bad request as a tool error', async () => {
    respond('bad request', 400, 'text/plain');
    const error = await register()
      .call({ url: 'https://example.com' })
      .catch((e: unknown) => e);
    expect(error).to.be.instanceOf(UserError);
    expect((error as Error).message).to.contain('status 400');
  });

  it('P14 fails on a server error without attaching anything', async () => {
    respond('boom', 500, 'text/plain');
    const error = await register()
      .call({ url: 'https://example.com' })
      .catch((e: unknown) => e);
    expect(error).to.be.instanceOf(Error);
    expect((error as Error).message).to.contain('500');
  });

  it('P15 refuses a reply that is not a PDF', async () => {
    respond('<html></html>', 200, 'text/html');
    const error = await register()
      .call({ url: 'https://example.com' })
      .catch((e: unknown) => e);
    expect(error).to.be.instanceOf(UserError);
    expect((error as Error).message).to.contain('not a PDF');
  });

  it('P16 rejects other schemes, paper sizes and signed-in inputs before any request', async () => {
    const { tool, parameters } = register();
    for (const params of [
      { url: 'https://example.com', paperSize: 'legal' },
      { url: 'https://example.com', orientation: 'sideways' },
      { url: 'https://example.com', fullPage: true },
      { url: 'https://example.com', html: '<p>' },
      { url: 'https://example.com', profile: 'x' },
      { url: 'https://example.com', cookies: [] },
      { url: 'https://example.com', session: 'x' },
    ])
      expect(parameters.safeParse(params).success, JSON.stringify(params)).to.be
        .false;
    for (const url of ['file:///etc/passwd', 'javascript:alert(1)']) {
      const error = await tool
        .execute(parameters.parse({ url }), context as never)
        .catch((e: unknown) => e);
      expect(error, url).to.be.instanceOf(UserError);
    }
    expect(fetchStub.called).to.equal(false);
  });

  it('P17 keeps the token out of the reply and the tool analytics properties', async () => {
    respond(pdfBytes(1024));
    const { call, fire } = register();
    const { content } = await call({ url: 'https://example.com' });
    expect(JSON.stringify(content)).not.to.contain(TOKEN);
    const props = fire.firstCall.args[2] as Record<string, unknown>;
    expect(props.url).to.equal('https://example.com');
    expect(JSON.stringify(props)).not.to.contain(TOKEN);
  });

  it('P18 builds a safe file name from any host name', async () => {
    respond(pdfBytes(1024));
    const { content } = await register().call({ url: 'http://[::1]:8080/a' });
    const uri = content[1].resource!.uri;
    const name = uri.slice('browserless://pdf/'.length);
    expect(name).to.match(/^[A-Za-z0-9._-]+\.pdf$/);
    expect(name).not.to.match(/[[\]:/]/);
    const stored = fileLinks.get(CAP.exec(content[0].text!)![1])!;
    expect(stored.filename).to.equal(name);
  });

  it('describes the tool without connector-banned words', () => {
    expect(PDF_DESCRIPTION).not.to.match(
      /SearXNG|Puppeteer|\/export API|\/performance API|crawl|stdio|curl|download|upgrade|pricing|\bplan\b/i,
    );
  });

  it('is marked as storing a file, not read-only', () => {
    const { tool } = register();
    expect(tool.annotations).to.deep.include({
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: true,
    });
  });
});
