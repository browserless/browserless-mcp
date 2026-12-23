import assert from 'node:assert/strict';
import { artifactServer } from '../helpers/artifact-server.js';
import { clearSession } from '../../src/lib/download-store.js';
import { fileLinks } from '../../src/lib/view-store.js';

const link =
  /the link works for 1 hour, until \S+\): (http\S+\/mcp\/files\/\S+)/;

// Some clients open an MCP session per tool call and end it right after, which
// drops every file stored for that session before the caller can fetch it.
describe('Saved files after the MCP session ends', () => {
  let fixture: Awaited<ReturnType<typeof artifactServer>>;

  beforeEach(async () => {
    fixture = await artifactServer();
    // Mirrors the production disconnect handler.
    fixture.server.on('disconnect', (event) =>
      clearSession(event.session.sessionId),
    );
  });
  afterEach(async () => {
    await fixture.close();
    await fileLinks.clear();
  });

  const lighthouse = Buffer.from(
    JSON.stringify({ data: { lighthouseVersion: '12', audits: {} } }),
  );
  for (const [tool, args, mimeType, body] of [
    [
      'function',
      { code: 'export default async () => "x"', toDisk: true },
      'text/plain',
      Buffer.from('function output'),
    ],
    [
      'export',
      { url: 'https://example.com', toDisk: true },
      'application/zip',
      Buffer.from('PK zip fixture'),
    ],
    [
      'performance',
      { url: 'https://example.com' },
      'application/json',
      lighthouse,
    ],
  ] as const) {
    it(`${tool}: the link still works after the session ends`, async () => {
      const { client, transport } = await fixture.connect(
        'fixture-session-link',
        false,
      );
      fixture.reply(mimeType, body);
      const result = await client.callTool({
        name: `browserless_${tool}`,
        arguments: args,
      });
      const text = (result.content as { text?: string }[])
        .map((part) => part.text ?? '')
        .join('\n');
      assert.notEqual(result.isError, true, text);
      assert.ok(!text.includes('/download/'), text);
      assert.ok(!text.includes('when the MCP session ends'), text);
      const url = text.match(link)?.[1];
      assert.ok(url?.startsWith(`${fixture.baseUrl}/mcp/files/`), text);

      await transport.terminateSession();
      await client.close();

      const expected =
        tool === 'performance'
          ? JSON.stringify(JSON.parse(body.toString()).data, null, 2)
          : body.toString();
      for (const attempt of [1, 2]) {
        const response = await fetch(url!);
        assert.equal(response.status, 200, `fetch ${attempt}`);
        assert.equal(await response.text(), expected);
      }
    });
  }

  for (const [tool, extra] of [
    ['function', { profile: 'saved-login' }],
    ['export', { profile: 'saved-login' }],
    ['performance', { profile: 'saved-login' }],
    [
      'performance',
      { config: { settings: { extraHeaders: { Cookie: 'a' } } } },
    ],
  ] as const) {
    it(`${tool}: ${Object.keys(extra)[0]} gets no link`, async () => {
      const { client } = await fixture.connect('fixture-session-link', false);
      fixture.reply(
        tool === 'performance' ? 'application/json' : 'text/plain',
        tool === 'performance' ? lighthouse : Buffer.from('private output'),
      );
      const result = await client.callTool({
        name: `browserless_${tool}`,
        arguments: {
          ...(tool === 'function'
            ? { code: 'export default async () => "x"', toDisk: true }
            : tool === 'export'
              ? { url: 'https://example.com', toDisk: true }
              : { url: 'https://example.com' }),
          ...extra,
        },
      });
      const text = JSON.stringify(result.content);
      assert.notEqual(result.isError, true, text);
      assert.ok(!text.includes('/mcp/files/'), text);
      assert.ok(text.includes(`${fixture.baseUrl}/download/`), text);
      if (tool === 'performance')
        assert.ok(text.includes('when the MCP session ends'), text);
    });
  }
});
