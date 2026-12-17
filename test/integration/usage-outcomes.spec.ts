import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const zeroCounters = {
  successful: 0,
  errored: 0,
  timedout: 0,
  queued: 0,
  rejected: 0,
  maxConcurrent: 0,
  captcha: 0,
  proxy: 0,
};

const cases: Array<{
  name: string;
  outcomes: [number | null, number | null, number | null] | null;
  rate?: string;
  used?: number;
}> = [
  { name: 'zero errors with timeouts', outcomes: [775, 0, 5], rate: '0.6' },
  { name: 'zero timeouts with errors', outcomes: [90, 10, 0], rate: '10.0' },
  { name: 'zero successes', outcomes: [0, 2, 3], rate: '100.0' },
  { name: 'successful requests only', outcomes: [10, 0, 0], rate: '0.0' },
  { name: 'all outcomes nonzero', outcomes: [90, 8, 2], rate: '10.0' },
  {
    name: 'missing outcomes stay missing',
    outcomes: [10, null, null],
    rate: '0.0',
  },
  { name: 'all zero without billed units', outcomes: [0, 0, 0], used: 0 },
  { name: 'all zero with billed units', outcomes: [0, 0, 0], used: 19 },
  { name: 'missing summary with billed units', outcomes: null, used: 19 },
];

describe('usage outcomes over real MCP stdio', () => {
  const client = new Client({ name: 'usage-test', version: '1.0.0' });
  let data: unknown;
  let variables: Record<string, unknown>;
  const backend = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    variables = JSON.parse(body).variables;
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ data }));
  });

  before(async () => {
    await new Promise<void>((resolve) =>
      backend.listen(0, '127.0.0.1', resolve),
    );
    const base = `http://127.0.0.1:${(backend.address() as AddressInfo).port}`;
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [fileURLToPath(new URL('../../src/index.js', import.meta.url))],
        env: {
          BROWSERLESS_TOKEN: 'fixture-token',
          BROWSERLESS_API_URL: base,
          BROWSERLESS_API_SERVER: base,
          TRANSPORT: 'stdio',
          ANALYTICS_ENABLED: 'false',
        },
        stderr: 'pipe',
      }),
    );
    assert.ok(
      (await client.listTools()).tools.some(
        (tool) => tool.name === 'browserless_usage',
      ),
    );
  });

  after(async () => {
    await client.close();
    await new Promise<void>((resolve, reject) =>
      backend.close((error) => (error ? reject(error) : resolve())),
    );
  });

  for (const test of cases) {
    it(test.name, async () => {
      const [successful, errored, timedout] = test.outcomes ?? [];
      data = {
        accountUsage: {
          summary: test.outcomes
            ? { ...zeroCounters, successful, errored, timedout }
            : null,
        },
        accountSummary: {
          cloudUnits: { used: test.used ?? 0, available: 1000 },
        },
      };
      const result = await client.callTool({
        name: 'browserless_usage',
        arguments: { timeframe: 'day', apiKeyIds: ['fixture-key'] },
      });
      assert.notEqual(result.isError, true);
      const text = (result.content as Array<{ text: string }>)[0].text;
      assert.equal(variables.timeframe, 'day');
      assert.deepEqual(variables.apiKeyIds, ['fixture-key']);
      assert.equal(variables.apiToken, 'fixture-token');
      assert.match(text, /Requests — last day, 1 selected key\(s\)/);
      for (const label of [
        'Queued',
        'Rejected',
        'Peak concurrency',
        'Captchas solved',
        'Proxy bytes',
      ]) {
        assert.ok(!text.includes(`- ${label}:`), text);
      }
      if (test.rate !== undefined) {
        for (const [index, label] of [
          'Successful',
          'Errored',
          'Timed out',
        ].entries()) {
          const value = test.outcomes![index];
          if (value === null) assert.ok(!text.includes(`- ${label}:`), text);
          else
            assert.ok(text.split('\n').includes(`- ${label}: ${value}`), text);
        }
        assert.ok(
          text.includes(`${test.rate}% of completed requests failed.`),
          text,
        );
      } else {
        assert.ok(!/^- (Successful|Errored|Timed out):/m.test(text), text);
        assert.ok(!text.includes('% of completed requests failed'), text);
        assert.ok(
          text.includes(
            test.used
              ? 'No per-request counters are recorded'
              : 'No requests recorded in this window.',
          ),
          text,
        );
        assert.ok(text.includes(`- Used: ${test.used}`), text);
      }
    });
  }
});
