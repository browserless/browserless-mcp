import { expect } from 'chai';
import sinon from 'sinon';
import { FastMCP, UserError } from 'fastmcp';
import type { Content } from 'fastmcp';
import { registerExportTool } from '../../src/tools/export.js';
import type { McpConfig } from '../../src/@types/types.js';
import { AnalyticsHelper } from '../../src/lib/analytics.js';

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

describe('browserless_export tool', () => {
  let fetchStub: sinon.SinonStub;

  beforeEach(() => {
    fetchStub = sinon.stub(globalThis, 'fetch');
    mockContext.reportProgress.resetHistory();
  });

  afterEach(() => {
    sinon.restore();
  });

  function getToolExecute(server: FastMCP) {
    const addToolSpy = sinon.spy(server, 'addTool');
    registerExportTool(server, mockConfig);
    return addToolSpy.firstCall.args[0].execute;
  }

  it('registers the tool on the server', () => {
    const server = new FastMCP({ name: 'test', version: '0.1.0' });
    expect(() => registerExportTool(server, mockConfig)).to.not.throw();
  });

  for (const binary of [false, true]) {
    it(`connector returns ${binary ? 'a file note' : 'text'} with only public page metadata`, async () => {
      fetchStub.resolves(
        new Response(binary ? Buffer.alloc(200, 42) : 'page text', {
          headers: { 'Content-Type': binary ? 'image/png' : 'text/html' },
        }),
      );
      const server = new FastMCP({ name: 'test', version: '0.1.0' });
      const spy = sinon.spy(server, 'addTool');
      registerExportTool(server, { ...mockConfig, complianceMode: true });
      const result = (await spy.firstCall.args[0].execute(
        { url: 'https://example.com' },
        mockContext,
      )) as { content: Array<{ text: string }> };
      expect(result.content[0].text).to.contain(
        binary
          ? 'This address returned a image/png file (200 bytes)'
          : 'page text',
      );
      expect(result.content[0].text).not.to.match(/[A-Za-z0-9+/]{200,}/);
      expect(result.content).to.have.length(1);
      expect(
        result.content[0].text.endsWith(
          `\n\n---\nURL: https://example.com\nContent-Type: ${binary ? 'image/png' : 'text/html'}\n---`,
        ),
      ).to.equal(true);
    });
  }

  it('connector rejects referer even when schema validation is bypassed', async () => {
    const server = new FastMCP({ name: 'test', version: '0.1.0' });
    const spy = sinon.spy(server, 'addTool');
    registerExportTool(server, { ...mockConfig, complianceMode: true });
    const error = await spy.firstCall.args[0]
      .execute(
        {
          url: 'https://example.com',
          gotoOptions: { referer: 'https://other.com' },
        },
        mockContext,
      )
      .catch((e) => e);
    expect(error).to.be.instanceOf(UserError);
    expect((error as Error).message).to.equal(
      'gotoOptions.referer is not available on this endpoint.',
    );
    expect(fetchStub.called).to.equal(false);
  });

  for (const [status, reason, category, code] of [
    [400, 'invalid_params', 'user_error', 'INVALID_PARAMS'],
    [401, 'unauthorized', 'user_error', 'UNAUTHORIZED'],
    [408, 'timeout', 'timeout', 'TIMEOUT'],
    [429, 'rate_limited', 'user_error', 'RATE_LIMITED'],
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
      registerExportTool(server, mockConfig, analytics);
      const err = await addTool.firstCall.args[0]
        .execute({ url: 'https://example.com' }, mockContext)
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expect(err).to.be.instanceOf(UserError);
      if (status === 429) {
        expect((err as Error).message).to.include(
          'limit: unknown; retry_after: unknown',
        );
        expect((err as Error).message).not.to.include('secret-body');
      } else {
        expect((err as Error).message).to.equal(
          `Export failed (status ${status}): secret-body`,
        );
      }
      expect(fire.calledOnce).to.be.true;
      const props = fire.firstCall.args[2];
      expect(props).to.include({
        success: false,
        ...(status === 429
          ? { rate_limit_scope: 'unknown' }
          : { ok: false, status_code: status }),
        error_category: category,
        error_reason: reason,
        error_code: code,
        error_source: 'api',
        error_status_code: status,
        error_status_origin: 'api',
      });
      expect(JSON.stringify(props)).not.to.include('secret-body');
    });
  }

  it('returns HTML content from an export', async () => {
    const htmlContent = '<html><body>Hello World</body></html>';
    fetchStub.resolves(
      new Response(htmlContent, {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      }),
    );

    const server = new FastMCP({ name: 'test', version: '0.1.0' });
    const execute = getToolExecute(server);

    const result = await execute({ url: 'https://example.com' }, mockContext);

    const content = (result as { content: Content[] }).content;
    expect(content).to.be.an('array');
    expect(content.length).to.be.at.least(2);

    const mainContent = content[0] as { type: string; text: string };
    expect(mainContent.text).to.include('Hello World');

    const metadata = content[1] as { type: string; text: string };
    expect(metadata.text).to.include('URL: https://example.com');
    expect(metadata.text).to.include('Content-Type: text/html');
    expect(metadata.text).to.include('Status: 200');
  });

  it('sends correct request to /export endpoint', async () => {
    fetchStub.resolves(
      new Response('<html></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      }),
    );

    const server = new FastMCP({ name: 'test', version: '0.1.0' });
    const execute = getToolExecute(server);

    await execute(
      {
        url: 'https://example.com',
        gotoOptions: { waitUntil: 'networkidle0' },
        bestAttempt: true,
        includeResources: false,
      },
      mockContext,
    );

    expect(fetchStub.calledOnce).to.be.true;
    const [url, options] = fetchStub.firstCall.args;
    expect(url).to.include('/export');
    expect(url).to.include('token=test-token');
    const body = JSON.parse(options.body);
    expect(body.url).to.equal('https://example.com');
    expect(body.gotoOptions).to.deep.equal({ waitUntil: 'networkidle0' });
    expect(body.bestAttempt).to.be.true;
    expect(body.includeResources).to.be.false;
  });

  it('handles PDF export with binary data', async () => {
    const pdfBuffer = Buffer.from('fake-pdf-binary');
    fetchStub.resolves(
      new Response(pdfBuffer, {
        status: 200,
        headers: {
          'Content-Type': 'application/pdf',
          'Content-Disposition': 'attachment; filename="output.pdf"',
        },
      }),
    );

    const server = new FastMCP({ name: 'test', version: '0.1.0' });
    const execute = getToolExecute(server);

    const result = await execute(
      { url: 'https://example.com/document.pdf' },
      mockContext,
    );

    const content = (result as { content: Content[] }).content;
    const mainContent = content[0] as { type: string; text: string };
    expect(mainContent.text).to.include('Exported');
    expect(mainContent.text).to.include('output.pdf');
    expect(mainContent.text).to.include(pdfBuffer.toString('base64'));
  });

  it('handles zip export when includeResources is set', async () => {
    const zipBuffer = Buffer.from('fake-zip-data');
    fetchStub.resolves(
      new Response(zipBuffer, {
        status: 200,
        headers: {
          'Content-Type': 'application/zip',
          'Content-Disposition': 'attachment; filename="example.com.zip"',
        },
      }),
    );

    const server = new FastMCP({ name: 'test', version: '0.1.0' });
    const execute = getToolExecute(server);

    const result = await execute(
      {
        url: 'https://example.com',
        includeResources: true,
      },
      mockContext,
    );

    const content = (result as { content: Content[] }).content;
    const mainContent = content[0] as { type: string; text: string };
    expect(mainContent.text).to.include('application/zip');

    const metadata = content[1] as { type: string; text: string };
    expect(metadata.text).to.include('Resources: included (ZIP)');
  });

  it('throws UserError on failed export', async () => {
    fetchStub.resolves(
      new Response('Bad Request', {
        status: 400,
        headers: { 'Content-Type': 'text/plain' },
      }),
    );

    const server = new FastMCP({ name: 'test', version: '0.1.0' });
    const execute = getToolExecute(server);

    try {
      await execute({ url: 'https://bad-url.example.com' }, mockContext);
      expect.fail('should have thrown');
    } catch (err) {
      expect(err).to.be.instanceOf(UserError);
      expect((err as Error).message).to.include('400');
    }
  });

  it('throws UserError for non-http protocol', async () => {
    const server = new FastMCP({ name: 'test', version: '0.1.0' });
    const execute = getToolExecute(server);

    try {
      await execute({ url: 'ftp://example.com/file' }, mockContext);
      expect.fail('should have thrown');
    } catch (err) {
      expect(err).to.be.instanceOf(UserError);
      expect((err as Error).message).to.include('ftp:');
    }
  });

  it('throws UserError when no token is provided', async () => {
    const noTokenConfig = { ...mockConfig, browserlessToken: undefined };
    const server = new FastMCP({ name: 'test', version: '0.1.0' });
    const addToolSpy = sinon.spy(server, 'addTool');
    registerExportTool(server, noTokenConfig);
    const execute = addToolSpy.firstCall.args[0].execute;

    try {
      await execute({ url: 'https://example.com' }, mockContext);
      expect.fail('should have thrown');
    } catch (err) {
      expect(err).to.be.instanceOf(UserError);
      expect((err as Error).message).to.include('No Browserless API token');
    }
  });

  it('reports progress during execution', async () => {
    fetchStub.resolves(
      new Response('<html></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      }),
    );

    const server = new FastMCP({ name: 'test', version: '0.1.0' });
    const execute = getToolExecute(server);

    await execute({ url: 'https://example.com' }, mockContext);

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

  it('uses hostname as default filename when no Content-Disposition', async () => {
    fetchStub.resolves(
      new Response('<html></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      }),
    );

    const server = new FastMCP({ name: 'test', version: '0.1.0' });
    const execute = getToolExecute(server);

    const result = await execute(
      { url: 'https://example.com/some/page' },
      mockContext,
    );

    const content = (result as { content: Content[] }).content;
    const metadata = content[1] as { type: string; text: string };
    expect(metadata.text).to.include('Filename: example.com');
  });

  it('does not include profile in the outbound URL when omitted', async () => {
    fetchStub.resolves(
      new Response('<html></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      }),
    );

    const server = new FastMCP({ name: 'test', version: '0.1.0' });
    const execute = getToolExecute(server);

    await execute({ url: 'https://example.com' }, mockContext);

    expect(fetchStub.calledOnce).to.be.true;
    const [url] = fetchStub.firstCall.args;
    expect(url).to.not.include('profile=');
  });

  it('forwards profile as a query parameter to /export', async () => {
    fetchStub.resolves(
      new Response('<html></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      }),
    );

    const server = new FastMCP({ name: 'test', version: '0.1.0' });
    const execute = getToolExecute(server);

    await execute(
      { url: 'https://example.com', profile: 'my-login' },
      mockContext,
    );

    const [url] = fetchStub.firstCall.args;
    expect(url).to.include('profile=my-login');
  });

  it('URL-encodes the profile name', async () => {
    fetchStub.resolves(
      new Response('<html></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      }),
    );

    const server = new FastMCP({ name: 'test', version: '0.1.0' });
    const execute = getToolExecute(server);

    await execute(
      { url: 'https://example.com', profile: 'profile with spaces' },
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
        { url: 'https://example.com', profile: 'missing' },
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
