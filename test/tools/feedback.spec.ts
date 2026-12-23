import { expect } from 'chai';
import sinon from 'sinon';
import { FastMCP, UserError } from 'fastmcp';
import type { Content } from 'fastmcp';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  ElicitRequestSchema,
  ListRootsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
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
  supportsFormElicitation: false,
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

  for (const action of [
    'accept',
    'decline',
    'cancel',
    'unconfirmed',
    'unsupported',
  ] as const) {
    it(`only submits with client confirmation: ${action}`, async () => {
      const submitStub = sinon.stub().resolves(filed(5921));
      // Tool calls look up the target's capabilities before running.
      fetchStub.callsFake(async (input, init) =>
        String(input).includes('/chromium/agent/capabilities?')
          ? new Response(null, { status: 404 })
          : submitStub(input, init),
      );
      const server = new FastMCP({ name: 'test', version: '0.1.0' });
      registerFeedbackTool(server, mockConfig);
      const client = new Client(
        { name: 'feedback-client', version: '1.0.0' },
        {
          capabilities: {
            roots: {},
            ...(action !== 'unsupported' && { elicitation: { form: {} } }),
          },
        },
      );
      const [clientTransport, serverTransport] =
        InMemoryTransport.createLinkedPair();
      let preview: string | undefined;
      let writesBeforeApproval: number | undefined;
      let releaseRoots!: () => void;
      const roots = new Promise<{ roots: [] }>((resolve) => {
        releaseRoots = () => resolve({ roots: [] });
      });
      client.setRequestHandler(ListRootsRequestSchema, () => roots);
      if (action !== 'unsupported') {
        client.setRequestHandler(ElicitRequestSchema, ({ params }) => {
          preview = params.message;
          writesBeforeApproval = submitStub.callCount;
          if (action === 'cancel' || action === 'decline') return { action };
          return {
            action: 'accept',
            content: { confirm: action === 'accept' },
          };
        });
      }
      const connected = server.connect(serverTransport);
      await client.connect(clientTransport);
      try {
        expect(server.sessions).to.have.length(0);
        const result = await client.callTool({
          name: 'browserless_feedback',
          arguments: {
            message: 'Output was missing the title',
            context: { detail: ['Bearer test-secret-for-redaction'] },
          },
        });
        expect(server.sessions).to.have.length(0);

        const sent = action === 'accept' || action === 'unsupported';
        expect(submitStub.callCount).to.equal(sent ? 1 : 0);
        expect(textOf(result)).to.include(
          sent ? 'ticket #5921' : 'Feedback was not sent',
        );
        if (action !== 'unsupported') {
          expect(writesBeforeApproval).to.equal(0);
          expect(preview).to.include('Output was missing the title');
          expect(preview).to.include('[REDACTED]');
          expect(preview).not.to.include('test-secret-for-redaction');
        }
        if (action === 'accept') {
          const { apiToken, context, ...report } =
            sentBody(submitStub).variables;
          expect(preview).not.to.include(apiToken);
          expect(JSON.parse(preview!.split('\n\n')[1])).to.deep.equal({
            ...report,
            context: JSON.parse(context),
          });
        }
      } finally {
        releaseRoots();
        const session = await connected;
        await client.close();
        await session.close();
      }
    });
  }

  it('redacts secrets in the message and context but not the ids', async () => {
    fetchStub.resolves(filed(1));
    const hexId = '0123456789abcdef0123456789abcdef01234567';

    await execute({
      message: 'Login failed with password=hunter2',
      context: {
        headers: {
          authorization: 'Basic dGVzdA==',
          'x-api-key': 'opaque',
          Accept: 'text/html',
        },
        diagnostics: [
          {
            sessionToken: 'fixture-one',
            clientSecret: 'fixture-two',
            accessTokenValue: 'fixture-four',
            tokenCount: 7,
          },
        ],
        userPassword: 'fixture-three',
        operationName: 'login',
        error: 'Auth failed for token: abc123',
        stage: 2,
      },
      sessionId: hexId,
      requestId: `attach:${hexId}`,
    });

    const { variables } = sentBody(fetchStub);
    expect(variables.message).to.equal('Login failed with [REDACTED]');
    expect(JSON.parse(variables.context)).to.deep.equal({
      headers: {
        authorization: '[REDACTED]',
        'x-api-key': '[REDACTED]',
        Accept: 'text/html',
      },
      diagnostics: [
        {
          sessionToken: '[REDACTED]',
          clientSecret: '[REDACTED]',
          accessTokenValue: '[REDACTED]',
          tokenCount: 7,
        },
      ],
      userPassword: '[REDACTED]',
      operationName: 'login',
      error: 'Auth failed for [REDACTED]',
      stage: 2,
    });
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
