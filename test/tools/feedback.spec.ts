import { expect } from 'chai';
import sinon from 'sinon';
import { FastMCP, UserError } from 'fastmcp';
import type { Content } from 'fastmcp';
import { z } from 'zod';

import {
  FeedbackParamsSchema,
  registerFeedbackTool,
} from '../../src/tools/feedback.js';
import type { McpConfig } from '../../src/@types/types.js';

const mockConfig: McpConfig = {
  browserlessToken: 'test-token',
  browserlessApiUrl: 'https://runtime.example.com',
  apiServerUrl: 'https://account.example.com',
  transport: 'stdio',
  port: 8080,
  requestTimeout: 30000,
  maxRetries: 3,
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

const context = (clientInfo?: { name?: string; version?: string }) => ({
  reportProgress: sinon.stub().resolves(),
  log: {
    debug: sinon.stub(),
    error: sinon.stub(),
    info: sinon.stub(),
    warn: sinon.stub(),
  },
  session: undefined,
  client: { version: clientInfo },
  streamContent: sinon.stub().resolves(),
  elicit: sinon.stub().resolves({ action: 'cancel' }),
});

const gql = (data: unknown) =>
  new Response(JSON.stringify({ data }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

const filed = (issueNumber: number) =>
  gql({ submitMcpFeedback: { issueNumber, refused: null } });

const textOf = (result: unknown) =>
  ((result as { content: Content[] }).content[0] as { text: string }).text;

const register = () => {
  const server = new FastMCP({ name: 'test', version: '0.1.0' });
  const addToolSpy = sinon.spy(server, 'addTool');
  registerFeedbackTool(server, mockConfig);
  return addToolSpy.firstCall.args[0];
};

const execute = (args: unknown, ctx: unknown = context()) =>
  (register().execute as (a: unknown, c: unknown) => Promise<unknown>)(
    args,
    ctx,
  );

const sentBody = (stub: sinon.SinonStub) =>
  JSON.parse(stub.firstCall.args[1].body as string);

describe('browserless_feedback', () => {
  let fetchStub: sinon.SinonStub;

  beforeEach(() => {
    fetchStub = sinon.stub(globalThis, 'fetch');
  });

  afterEach(() => sinon.restore());

  it('sends one submitMcpFeedback mutation and reports the ticket number', async () => {
    fetchStub.resolves(filed(5921));

    const result = await execute({
      message: 'Crawl output was confusing',
      category: 'confusing_output',
      severity: 'low',
      toolName: 'browserless_crawl',
    });

    expect(textOf(result)).to.equal(
      'Feedback sent to Browserless (ticket #5921). The team may follow up by email.',
    );
    expect(fetchStub.callCount).to.equal(1);
    expect(fetchStub.firstCall.args[0]).to.equal(
      'https://account.example.com/graphql',
    );
    const body = sentBody(fetchStub);
    expect(body.query).to.contain('submitMcpFeedback');
    expect(body.variables).to.include({
      apiToken: 'test-token',
      message: 'Crawl output was confusing',
      category: 'confusing_output',
      severity: 'low',
      toolName: 'browserless_crawl',
      transport: 'stdio',
    });
  });

  it('redacts secrets in the message and context but not the ids', async () => {
    fetchStub.resolves(filed(1));
    const hexId = '0123456789abcdef0123456789abcdef01234567';

    await execute({
      message: 'Login failed with password=hunter2',
      context: 'token: abc123',
      sessionId: hexId,
      requestId: `attach:${hexId}`,
    });

    const { variables } = sentBody(fetchStub);
    expect(variables.message).to.equal('Login failed with [REDACTED]');
    expect(variables.context).to.equal('[REDACTED]');
    expect(variables.sessionId).to.equal(hexId);
    expect(variables.requestId).to.equal(`attach:${hexId}`);
  });

  it('clamps after redaction and bounds the client identity', async () => {
    fetchStub.resolves(filed(1));

    await execute(
      { message: `password=x ${'a'.repeat(1989)}` },
      context({ name: 'c'.repeat(300), version: 'v'.repeat(300) }),
    );

    const { variables } = sentBody(fetchStub);
    expect(variables.message).to.have.length.at.most(2000);
    expect(variables.message).to.contain('[REDACTED]');
    expect(variables.clientName).to.have.length(100);
    expect(variables.clientVersion).to.have.length(100);
  });

  it('does not retry a network failure, so a ticket is never filed twice', async () => {
    fetchStub.rejects(new TypeError('fetch failed'));

    await execute({ message: 'hello' }).then(
      () => expect.fail('expected a failure'),
      () => undefined,
    );

    expect(fetchStub.callCount).to.equal(1);
  });

  it('tells the user when the server rate-limits feedback', async () => {
    fetchStub.resolves(
      gql({
        submitMcpFeedback: { issueNumber: null, refused: 'rate_limited' },
      }),
    );

    const error = await execute({ message: 'hello' }).then(
      () => expect.fail('expected a failure'),
      (err: unknown) => err,
    );

    expect(error).to.be.instanceOf(UserError);
    expect((error as Error).message).to.equal(
      'Too much feedback sent recently. Try again later.',
    );
  });

  it('tells the user when the feedback could not be filed', async () => {
    fetchStub.resolves(
      gql({ submitMcpFeedback: { issueNumber: null, refused: 'unavailable' } }),
    );

    const error = await execute({ message: 'hello' }).then(
      () => expect.fail('expected a failure'),
      (err: unknown) => err,
    );

    expect(error).to.be.instanceOf(UserError);
    expect((error as Error).message).to.equal(
      "Feedback couldn't be sent right now. Try again later.",
    );
  });

  it('treats a response without a ticket number as not sent', async () => {
    fetchStub.resolves(
      gql({ submitMcpFeedback: { issueNumber: null, refused: null } }),
    );

    const error = await execute({ message: 'hello' }).then(
      () => expect.fail('expected a failure'),
      (err: unknown) => err,
    );

    expect(error).to.be.instanceOf(UserError);
    expect((error as Error).message).to.equal(
      "Feedback couldn't be sent right now. Try again later.",
    );
  });

  describe('schema', () => {
    it('does not ask the model for the user prompt', () => {
      const parameters = register().parameters as z.ZodObject<z.ZodRawShape>;
      expect(parameters.shape).to.not.have.property('_prompt');
    });

    it('is a flat object with no unions, for hosted-MCP import', () => {
      const json = JSON.stringify(
        z.toJSONSchema(FeedbackParamsSchema, { io: 'input' }),
      );
      expect(json).to.not.contain('anyOf');
      expect(json).to.not.contain('oneOf');
      expect(json).to.not.contain('"type":"null"');
    });

    // The server trims before its length check; a blank message reaching it
    // would throw and count a failure against the hosted MCP's shared IP.
    it('rejects a blank message', () => {
      expect(
        FeedbackParamsSchema.safeParse({ message: ' \n ' }).success,
      ).to.equal(false);
    });

    it('rejects a 2001-char message', () => {
      expect(
        FeedbackParamsSchema.safeParse({ message: 'a'.repeat(2001) }).success,
      ).to.equal(false);
    });

    it('rejects a requestId containing a space', () => {
      expect(
        FeedbackParamsSchema.safeParse({ message: 'hi', requestId: 'req 1' })
          .success,
      ).to.equal(false);
    });

    it('declares a write that reaches the outside world', () => {
      expect(register().annotations).to.deep.equal({
        title: 'Send feedback to Browserless',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      });
    });
  });
});
