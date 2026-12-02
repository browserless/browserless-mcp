import { expect } from 'chai';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import WebSocket, { WebSocketServer } from 'ws';
import sinon from 'sinon';
import http from 'node:http';
import {
  activeAgentSessionCount,
  buildAgentWsUrl,
  closeSession,
  closeSessionByHandle,
  destroySession,
  createRepeatState,
  detectRepetition,
  getActiveSessionByHandle,
  getOrCreateSession,
  getSessionKey,
  isRetryableUpgradeError,
  PersonaConflictError,
  ProfileNotFoundError,
  preflightAgentCapabilities,
  proxyFingerprint,
  sessionHandle,
  sweepSessions,
  sweptSessionTotal,
  dropMcpSession,
  send,
  startHumanHandoff,
  releaseHumanHandoff,
  HumanHandoffActiveError,
  UpgradeError,
} from '../../src/lib/agent-client.js';
import type { PersonaOptions, ProxyOptions } from '../../src/@types/types.js';
import {
  makeAcceptingServer,
  makeRejectingServer,
  makeStallingServer,
  makeRespondingServer,
  AgentErrorFrame,
} from '../helpers/upgrade-server.js';
import { metrics } from '@opentelemetry/api';
import {
  MeterProvider,
  PeriodicExportingMetricReader,
  AggregationTemporality,
  type PushMetricExporter,
  type ResourceMetrics,
} from '@opentelemetry/sdk-metrics';
import {
  createSyncInstruments,
  resetSyncInstruments,
} from '../../src/lib/metrics-recorders.js';
import { classifyAgentError } from '../../src/lib/error-classifier.js';
import { hashToken } from '../../src/lib/utils.js';

describe('agent-client response containment', () => {
  let peer: WebSocketServer;
  beforeEach(async () => {
    peer = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await once(peer, 'listening');
  });
  afterEach(async () => {
    for (const ws of peer.clients) ws.terminate();
    await new Promise<void>((resolve) => peer.close(() => resolve()));
  });
  const open = () => {
    const address = peer.address();
    assert(address && typeof address !== 'string');
    return getOrCreateSession(
      'response-containment',
      `http://127.0.0.1:${address.port}`,
      'fixture-token',
    );
  };

  for (const frame of [
    'null',
    '{invalid',
    'true',
    '42',
    '"text"',
    '[]',
    '{"id":null}',
    '{"id":"1"}',
    '{"id":1e999}',
    '{"id":null,"error":{}}',
  ]) {
    it(`contains malformed frames to their connection (${frame})`, async () => {
      peer.on('connection', (ws) => {
        let count = 0;
        ws.on('message', () => {
          if (++count === 2) ws.send(frame);
        });
      });
      const healthyPeer = await makeRespondingServer(() => ({ healthy: true }));
      try {
        const failed = await open();
        const healthy = await getOrCreateSession(
          'healthy-containment',
          healthyPeer.url,
          'fixture-token',
        );
        assert.deepEqual((await send(healthy, 'snapshot')).result, {
          healthy: true,
        });
        const closed = once(failed.ws, 'close');
        const results = await Promise.allSettled([
          send(failed, 'evaluate', {}, 1500),
          send(failed, 'getCookies', {}, 1500),
          send(healthy, 'snapshot', {}, 1500),
        ]);
        for (const result of results.slice(0, 2)) {
          assert.equal(result.status, 'rejected');
          if (result.status === 'rejected') {
            const classified = classifyAgentError({
              err: result.reason,
              cmd: { method: 'evaluate', params: {} },
            });
            assert.equal(classified.category, 'SESSION_LOST');
            assert.match(classified.recovery, /goto.*snapshot/i);
          }
        }
        await closed;
        assert.equal(results[2].status, 'fulfilled');
        assert.deepEqual((await send(healthy, 'snapshot')).result, {
          healthy: true,
        });
      } finally {
        await healthyPeer.close();
      }
    });
  }

  it('contains and logs a malformed frame even between commands', async () => {
    const connected = once(peer, 'connection');
    const session = await open();
    const [ws] = await connected;
    const closed = once(session.ws, 'close');
    const log = sinon.stub(console, 'error');
    const raw = 'bad-frame-' + 'x'.repeat(300);
    try {
      ws.send(raw);
      await closed;
      const diagnostic = log.args.find(([message]) =>
        String(message).includes('malformed WS frame'),
      );
      assert(diagnostic, 'missing malformed-frame diagnostic');
      assert.deepEqual(diagnostic, ['[agent-client] malformed WS frame']);
    } finally {
      log.restore();
    }
  });

  for (const [frame, label] of [
    [
      '{"cookies":[{"value":"private-cookie-value"}]}',
      'ignored id-less WS frame',
    ],
    [
      '{"id":null,"error":{"message":"private-cookie-value"}}',
      'uncorrelated WS error',
    ],
  ]) {
    it(`logs ${label} without response contents`, async () => {
      const connected = once(peer, 'connection');
      const session = await open();
      const [ws] = await connected;
      const log = sinon.stub(console, 'error');
      try {
        const received = once(session.ws, 'message');
        ws.send(frame);
        await received;
        assert.deepEqual(log.args, [[`[agent-client] ${label}`]]);
        assert.equal(session.ws.readyState, WebSocket.OPEN);
      } finally {
        log.restore();
      }
    });
  }

  it('does not assign an uncorrelated error to concurrent commands', async () => {
    peer.on('connection', (ws) => {
      const ids: number[] = [];
      ws.on('message', (data) => {
        const { id } = JSON.parse(data.toString());
        ids.push(id);
        if (ids.length === 2) {
          ws.send(
            JSON.stringify({ id: null, error: { message: 'Invalid JSON' } }),
          );
          ws.send(JSON.stringify({ id: ids[1], result: 'second command' }));
          ws.send(JSON.stringify({ id: ids[0], result: 'first command' }));
        } else if (ids.length > 2) {
          ws.send(JSON.stringify({ id, result: 'same browser' }));
        }
      });
    });
    const session = await open();
    const results = await Promise.allSettled([
      send(session, 'snapshot', {}, 1500),
      send(session, 'getCookies', {}, 1500),
    ]);
    assert.deepEqual(results[0], {
      status: 'fulfilled',
      value: { id: 1, result: 'first command' },
    });
    assert.deepEqual(results[1], {
      status: 'fulfilled',
      value: { id: 2, result: 'second command' },
    });
    assert.equal((await send(session, 'snapshot')).result, 'same browser');
    assert.equal(peer.clients.size, 1);
  });

  it('ignores idle protocol errors and removes timed-out requests before matching errors', async () => {
    const connected = once(peer, 'connection');
    const session = await open();
    const socket = session.ws;
    const [ws] = await connected;
    const received = once(socket, 'message');
    ws.send(JSON.stringify({ id: null, error: { message: 'Idle error' } }));
    await received;
    ws.on('message', (data: Buffer) => {
      const { id } = JSON.parse(data.toString());
      if (id === 2)
        ws.send(
          JSON.stringify({ id: null, error: { message: 'Invalid JSON' } }),
        );
      if (id === 3) ws.send(JSON.stringify({ id, result: 'still usable' }));
    });
    await assert.rejects(send(session, 'snapshot', {}, 20), /timed out/);
    assert.deepEqual(await send(session, 'getCookies', {}, 1500), {
      id: 2,
      error: { message: 'Invalid JSON' },
    });
    assert.equal((await send(session, 'snapshot')).result, 'still usable');
    assert.equal(session.ws, socket);
  });

  it('resolves null-ID errors with only allowed, typed error fields', async () => {
    peer.on('connection', (ws) => {
      ws.on('message', () =>
        ws.send(
          '{"id":null,"error":{"message":"Invalid JSON","code":"INVALID_PARAMS","retryable":false,"suggestion":"Fix the command","__proto__":{"polluted":true},"stack":"untrusted","extra":true}}',
        ),
      );
    });
    const session = await open();
    const response = await send(session, 'getCookies', {}, 1500);
    assert.deepEqual(response, {
      id: 1,
      error: {
        code: 'INVALID_PARAMS',
        message: 'Invalid JSON',
        retryable: false,
        suggestion: 'Fix the command',
      },
    });
    assert.equal(Object.getPrototypeOf(response.error), Object.prototype);
  });

  it('preserves the connection after an error with no id key', async () => {
    peer.on('connection', (ws) => {
      ws.on('message', (data) => {
        const { id, method } = JSON.parse(data.toString());
        ws.send(
          JSON.stringify(
            method === 'getCookies'
              ? { error: { message: 'Invalid JSON' } }
              : { id, result: 'same browser' },
          ),
        );
      });
    });
    const session = await open();
    const socket = session.ws;
    assert.deepEqual(await send(session, 'getCookies', {}, 1500), {
      id: 1,
      error: { message: 'Invalid JSON' },
    });
    assert.equal((await send(session, 'snapshot')).result, 'same browser');
    assert.equal(session.ws, socket);
  });

  it('accepts an in-flight reply while the session is closing normally', async () => {
    const connected = once(peer, 'connection');
    const session = await open();
    const [ws] = await connected;
    const received = once(ws, 'message');
    const response = send(session, 'getCookies', {}, 1500);
    const [data] = await received;
    const { id } = JSON.parse(data.toString());
    const closed = once(session.ws, 'close');
    assert.equal(
      await closeSessionByHandle(session.handle, 'fixture-token'),
      true,
    );
    assert.equal(session.ws.readyState, WebSocket.CLOSING);
    ws.send(JSON.stringify({ id, result: { cookies: [] } }));
    assert.deepEqual(await response, { id, result: { cookies: [] } });
    await closed;
  });

  it('ignores and logs id-less event frames while idle and during a command', async () => {
    const connected = once(peer, 'connection');
    const session = await open();
    const [ws] = await connected;
    const log = sinon.stub(console, 'error');
    try {
      const received = once(session.ws, 'message');
      ws.send('{}');
      await received;
      ws.on('message', (data: Buffer) => {
        const { id } = JSON.parse(data.toString());
        ws.send('{"method":"event","params":{"text":"notice"}}');
        ws.send(JSON.stringify({ id, result: 'same browser' }));
      });
      assert.equal(
        (await send(session, 'snapshot', {}, 100)).result,
        'same browser',
      );
      assert.equal(session.ws.readyState, WebSocket.OPEN);
      assert(log.args.some(([message]) => String(message).includes('id-less')));
    } finally {
      log.restore();
    }
  });

  it('rejects a socket that starts closing before dispatch without waiting for timeout', async () => {
    const session = await open();
    let checks = 0;
    const state = sinon
      .stub(session.ws, 'readyState')
      .get(() => (++checks === 1 ? WebSocket.OPEN : WebSocket.CLOSING));
    try {
      await assert.rejects(
        send(session, 'getCookies', {}, 40),
        /WebSocket closed.*getCookies/,
      );
    } finally {
      state.restore();
    }
  });

  it('rejects an unmanaged socket without leaving a timeout behind', async () => {
    const session = await open();
    const address = peer.address();
    assert(address && typeof address !== 'string');
    const ws = new WebSocket(`ws://127.0.0.1:${address.port}`);
    await once(ws, 'open');
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout'],
    });
    try {
      await assert.rejects(
        send({ ...session, ws }, 'snapshot', {}, 40),
        /response dispatcher/i,
      );
      await clock.tickAsync(50);
      assert.equal(clock.countTimers(), 0);
    } finally {
      clock.restore();
      ws.terminate();
    }
  });

  it('includes the method in errors for every command awaiting a closed socket', async () => {
    peer.on('connection', (ws) => {
      let count = 0;
      ws.on('message', () => {
        if (++count === 2) ws.close();
      });
    });
    const session = await open();
    const results = await Promise.allSettled([
      send(session, 'snapshot', {}, 1500),
      send(session, 'getCookies', {}, 1500),
    ]);
    for (const [index, method] of ['snapshot', 'getCookies'].entries()) {
      const result = results[index];
      assert.equal(result.status, 'rejected');
      if (result.status === 'rejected')
        assert.equal(
          result.reason.message,
          `Agent WebSocket closed while waiting for "${method}" response`,
        );
    }
  });

  it('keeps ping/pong, unmatched IDs, and out-of-order results compatible', async () => {
    let pongs = 0;
    peer.on('connection', (ws) => {
      const ids: number[] = [];
      ws.on('pong', () => {
        if (++pongs !== 2) return;
        ws.send(JSON.stringify({ id: 999, result: 'unrelated' }));
        ws.send(JSON.stringify({ id: ids[1], error: { message: 'rejected' } }));
        ws.send(JSON.stringify({ id: ids[0], result: null, extra: true }));
      });
      ws.on('message', (data) => {
        ids.push(JSON.parse(data.toString()).id);
        ws.ping('not JSON');
      });
    });
    const session = await open();
    assert.deepEqual(
      await Promise.all([
        send(session, 'snapshot', {}, 1500),
        send(session, 'getCookies', {}, 1500),
      ]),
      [
        { id: 1, result: null, extra: true },
        { id: 2, error: { message: 'rejected' } },
      ],
    );
    assert.equal(pongs, 2);
  });
});

describe('agent-client explicit close during human handoff', () => {
  it('blocks scope and source changes until the handoff is released', async () => {
    const server = await makeRespondingServer(() => ({ ok: true }));
    const open = (source = 'original', integrationId?: string) =>
      getOrCreateSession(
        'handoff-scope',
        server.url,
        'scope-token',
        undefined,
        undefined,
        undefined,
        'attached-handoff',
        false,
        source,
        'attach:attached-handoff',
        integrationId,
      );
    const session = await open('original', 'vault');
    try {
      await startHumanHandoff(session, { timeout: 60_000 }, 'scope');
      for (const [source, integration] of [
        ['other', 'vault'],
        ['original', 'other-vault'],
        ['original', undefined],
        ['original', 'vault'],
      ] as const)
        await assert.rejects(
          () => open(source, integration),
          HumanHandoffActiveError,
        );
      expect(server.hits()).to.equal(1);
      releaseHumanHandoff(session, 'scope');
      expect(await open('original', 'vault')).to.equal(session);
      expect((await send(session, 'snapshot')).result).to.deep.equal({
        ok: true,
      });
    } finally {
      releaseHumanHandoff(session);
      await server.close();
    }
  });

  it('requires explicit close after a disconnected handoff expires', async () => {
    const server = await makeRespondingServer(() => ({}));
    const open = () =>
      getOrCreateSession(
        'handoff-expiry',
        server.url,
        'expiry-token',
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        undefined,
        's:handoff-expiry',
      );
    const session = await open();
    let clock: sinon.SinonStub | undefined;
    try {
      await startHumanHandoff(session, { timeout: 60_000 }, 'expiry');
      const closed = new Promise<void>((resolve) =>
        session.ws.once('close', resolve),
      );
      session.ws.terminate();
      await closed;
      const expiredAt = Date.now() + 60_001;
      clock = sinon.stub(Date, 'now').returns(expiredAt);
      await assert.rejects(open, HumanHandoffActiveError);
      expect(server.hits()).to.equal(1);
      await closeSession(
        'handoff-expiry',
        'expiry-token',
        undefined,
        undefined,
        undefined,
        undefined,
        session.handle,
      );
      expect(await open()).not.to.equal(session);
      expect(server.hits()).to.equal(2);
    } finally {
      clock?.restore();
      releaseHumanHandoff(session);
      await server.close();
    }
  });

  for (const attachment of [undefined, 'handoff-browser']) {
    it(`clears the closed session's guard without unlocking a later handoff (attached=${Boolean(attachment)})`, async () => {
      const server = await makeRespondingServer(() => ({}));
      const open = () =>
        getOrCreateSession(
          'handoff-close',
          server.url,
          'handoff-close-token',
          undefined,
          undefined,
          undefined,
          attachment,
          false,
          undefined,
          's:handoff-close',
        );
      const first = await open();
      let next;
      try {
        await startHumanHandoff(first, { timeout: 60_000 }, 'first');
        await closeSession(
          'handoff-close',
          'handoff-close-token',
          undefined,
          undefined,
          undefined,
          attachment,
          first.handle,
        );
        next = await open();
        expect(next).not.to.equal(first);
        await startHumanHandoff(next, { timeout: 60_000 }, 'next');
        releaseHumanHandoff(first, 'first');
        let error;
        try {
          await send(next, 'snapshot');
        } catch (caught) {
          error = caught;
        }
        expect(error).to.be.instanceOf(HumanHandoffActiveError);
      } finally {
        releaseHumanHandoff(first);
        if (next) releaseHumanHandoff(next);
        await server.close();
      }
    });
  }
});

describe('agent-client repetition identity', () => {
  it('bounds history while retaining recently repeated batches', () => {
    const state = createRepeatState();
    const batch = (value: number) => [
      { method: 'evaluate', params: { value } },
    ];
    for (let i = 0; i < 1024; i++) detectRepetition(state, batch(i));
    expect(state.size).to.equal(1024);
    expect(detectRepetition(state, batch(0)).count).to.equal(2);
    detectRepetition(state, batch(1024));
    expect(state.size).to.equal(1024);
    expect(detectRepetition(state, batch(0)).warning).to.include('3 times');
    expect(detectRepetition(state, batch(1)).count).to.equal(1);
    for (let i = 1025; i < 4096; i++) detectRepetition(state, batch(i));
    expect(state.size).to.equal(1024);
  });

  it('ignores object key order but preserves values and array/command order', () => {
    const state = createRepeatState();
    const a = { method: 'evaluate', params: { args: [{ a: 1, b: 2 }, 3] } };
    const b = { method: 'snapshot', params: {} };
    expect(detectRepetition(state, [a, b]).count).to.equal(1);
    expect(detectRepetition(state, [b, a]).count).to.equal(1);
    expect(
      detectRepetition(state, [
        { method: 'evaluate', params: { args: [3, { b: 2, a: 1 }] } },
        b,
      ]).count,
    ).to.equal(1);
    expect(
      detectRepetition(state, [
        { method: 'evaluate', params: { args: [{ b: 9, a: 1 }, 3] } },
        b,
      ]).count,
    ).to.equal(1);
    expect(
      detectRepetition(state, [
        { method: 'evaluate', params: { args: [{ b: 2, a: 1 }, 3] } },
        b,
      ]).count,
    ).to.equal(2);
    const third = detectRepetition(state, [a, b]);
    expect(third.count).to.equal(3);
    expect(third.warning).to.include('3 times');
    expect(
      [...state.keys()].every((key) => /^[a-f0-9]{64}$/.test(key)),
    ).to.equal(true);
  });
});

describe('agent-client reconnection telemetry', () => {
  afterEach(() => sinon.restore());

  it('uses the canonical attach handle on initial connection and reconnect despite a corrupt echo', async () => {
    const upgrades = sinon.spy(http.Server.prototype, 'emit');
    const server = await makeRespondingServer(() => ({}));
    try {
      const session = await getOrCreateSession(
        'attach-headers',
        server.url,
        'tok',
        undefined,
        undefined,
        undefined,
        'header-browser',
        false,
        undefined,
        'attach:corrupted',
      );
      expect(session.handle).to.equal('attach:header-browser');
      const closed = new Promise<void>((resolve) =>
        session.ws.once('close', () => resolve()),
      );
      session.ws.terminate();
      await closed;
      await send(session, 'getCookies');
      const headers = upgrades
        .getCalls()
        .filter((call) => call.args[0] === 'upgrade')
        .map((call) => (call.args[1] as http.IncomingMessage).headers);
      expect(headers).to.have.length(2);
      for (const header of headers) {
        expect(header['x-browserless-agent-session']).to.equal(
          'attach:header-browser',
        );
      }
    } finally {
      await server.close();
    }
  });

  for (const source of [undefined, 'test-client']) {
    it(`forwards the session handle on initial connection and reconnect (source=${source})`, async () => {
      const upgrades = sinon.spy(http.Server.prototype, 'emit');
      const server = await makeRespondingServer(() => ({}));
      try {
        const session = await getOrCreateSession(
          'session-header',
          server.url,
          'tok',
          undefined,
          undefined,
          undefined,
          undefined,
          false,
          source,
        );
        const closed = new Promise<void>((resolve) =>
          session.ws.once('close', () => resolve()),
        );
        session.ws.terminate();
        await closed;
        await send(session, 'getCookies');

        const headers = upgrades
          .getCalls()
          .filter((call) => call.args[0] === 'upgrade')
          .map((call) => (call.args[1] as http.IncomingMessage).headers);
        expect(headers).to.have.length(2);
        for (const upgrade of headers) {
          expect(upgrade['x-browserless-agent-session']).to.equal(
            session.handle,
          );
          expect(upgrade['x-browserless-mcp-source']).to.equal(source);
          expect(upgrade['x-browserless-mcp-tool']).to.equal(
            'browserless_agent',
          );
        }
      } finally {
        await server.close();
      }
    });
  }

  it('reports a fresh connection when send reconnects an acquired session', async () => {
    const clock = sinon.useFakeTimers({ now: 1000, toFake: ['Date'] });
    const server = await makeRespondingServer(() => ({}));
    try {
      const session = await getOrCreateSession(
        'reconnect-telemetry',
        server.url,
        'tok',
      );
      session.mediaPageUrl = 'https://previous.example/';
      session.ws.terminate();
      clock.setSystemTime(9000);
      const acquired = sinon.spy();
      await send(session, 'getCookies', {}, undefined, acquired);
      expect(acquired.calledOnceWithExactly(false, 0)).to.equal(true);
      expect(session.mediaPageUrl).to.equal(undefined);
      expect(server.hits()).to.equal(2);
    } finally {
      await server.close();
    }
  });
});

describe('agent-client upstream success telemetry (A3 regression)', () => {
  // Regression: a JSON-RPC error resolves as {error} (no throw), so success
  // must be tagged !response.error, not hardcoded true.
  let provider: MeterProvider;
  let captured: ResourceMetrics[];

  const setupCapture = () => {
    resetSyncInstruments();
    captured = [];
    const exporter: PushMetricExporter = {
      export: (rm, cb) => {
        captured.push(rm);
        cb({ code: 0 });
      },
      forceFlush: () => Promise.resolve(),
      shutdown: () => Promise.resolve(),
      selectAggregationTemporality: () => AggregationTemporality.CUMULATIVE,
    };
    const reader = new PeriodicExportingMetricReader({
      exporter,
      exportIntervalMillis: 2 ** 31 - 1,
    });
    provider = new MeterProvider({ readers: [reader] });
    // setGlobalMeterProvider no-ops if one is already registered by another spec
    // in this process; clear first so our instruments bind to this provider.
    metrics.disable();
    metrics.setGlobalMeterProvider(provider);
    createSyncInstruments();
    return reader;
  };

  const upstreamPoint = (method: string) =>
    captured
      .flatMap((rm) => rm.scopeMetrics.flatMap((sm) => sm.metrics))
      .find(
        (m) => m.descriptor.name === 'browserless.mcp.agent.upstream.duration',
      )
      ?.dataPoints.find((d) => d.attributes.method === method);

  afterEach(async () => {
    await provider?.shutdown();
    metrics.disable();
    resetSyncInstruments();
    sinon.restore();
  });

  it('tags success=false when the upstream resolves a JSON-RPC {error} payload', async () => {
    const reader = setupCapture();
    const server = await makeRespondingServer(
      () =>
        new AgentErrorFrame({ code: 'NAVIGATION_FAILED', message: 'blocked' }),
    );
    try {
      const session = await getOrCreateSession('a3-error', server.url, 'tok');
      const response = await send(session, 'goto', { url: 'https://x.test' });
      // Behavior is preserved: the error payload is returned, not thrown.
      expect((response as { error?: unknown }).error).to.not.equal(undefined);
      await reader.forceFlush();
      const pt = upstreamPoint('goto');
      expect(pt, 'no upstream sample for goto').to.not.equal(undefined);
      expect(pt?.attributes.success).to.equal(false);
    } finally {
      await server.close();
    }
  });

  it('tags success=true when the upstream resolves a normal result', async () => {
    const reader = setupCapture();
    const server = await makeRespondingServer(() => ({ ok: true }));
    try {
      const session = await getOrCreateSession('a3-ok', server.url, 'tok');
      await send(session, 'snapshot', {});
      await reader.forceFlush();
      const pt = upstreamPoint('snapshot');
      expect(pt, 'no upstream sample for snapshot').to.not.equal(undefined);
      expect(pt?.attributes.success).to.equal(true);
    } finally {
      await server.close();
    }
  });

  it('records session.cleanup.age{agent} on explicit closeSession (the one-shot path)', async () => {
    const reader = setupCapture();
    const server = await makeRespondingServer(() => ({}));
    try {
      // Pass an explicit echoedSessionId so the create/close keys match (a bare
      // create otherwise gets a random `s:<uuid>` handle the close can't name).
      await getOrCreateSession(
        'life-1',
        server.url,
        'tok',
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        undefined,
        'echo-1',
      );
      // Explicit close (what the one-shot agent teardown calls) must emit a
      // lifetime sample — not only idle/cap eviction via properClose.
      closeSession(
        'life-1',
        'tok',
        undefined,
        undefined,
        undefined,
        undefined,
        'echo-1',
      );
      await reader.forceFlush();
      const life = captured
        .flatMap((rm) => rm.scopeMetrics.flatMap((sm) => sm.metrics))
        .find(
          (m) => m.descriptor.name === 'browserless.mcp.session.cleanup.age',
        );
      const pt = life?.dataPoints.find((d) => d.attributes.kind === 'agent');
      expect(pt, 'no agent lifetime recorded on closeSession').to.not.equal(
        undefined,
      );
    } finally {
      await server.close();
    }
  });
});

describe('agent-client buildAgentWsUrl', () => {
  it('rejects a residential preset with a datacenter proxy', () => {
    expect(() =>
      buildAgentWsUrl('https://host', 'tok', {
        proxy: 'datacenter',
        proxyPreset: 'px_amazon01',
      }),
    ).to.throw();
  });

  // A base carrying a query used to concatenate into path `/` — the raw CDP
  // socket — so every agent method came back as -32601 "wasn't found".
  it('ignores a query string on the configured api url', () => {
    const url = new URL(
      buildAgentWsUrl('http://localhost:3000?token=leaked', 'tok'),
    );

    expect(url.pathname).to.equal('/chromium/agent');
    expect(url.searchParams.get('token')).to.equal('tok');
    expect(url.toString()).to.not.include('leaked');
  });

  it('keeps a subpath prefix on the configured api url', () => {
    const url = new URL(buildAgentWsUrl('http://host/browserless/', 'tok'));

    expect(url.pathname).to.equal('/browserless/chromium/agent');
  });

  it('uses ws:// for http and only sets token when no proxy options are passed', () => {
    const url = new URL(buildAgentWsUrl('http://localhost:3000', 'tok'));
    expect(url.protocol).to.equal('ws:');
    expect(url.host).to.equal('localhost:3000');
    expect(url.pathname).to.equal('/chromium/agent');
    expect([...url.searchParams.keys()]).to.deep.equal(['token']);
    expect(url.searchParams.get('token')).to.equal('tok');
    expect(url.searchParams.has('timeout')).to.equal(false);
  });

  it('uses wss:// for https', () => {
    const url = new URL(buildAgentWsUrl('https://mcp.browserless.io', 'tok'));
    expect(url.protocol).to.equal('wss:');
  });

  it('strips a trailing slash from apiUrl so the path is single-slashed', () => {
    const url = new URL(buildAgentWsUrl('http://localhost:3000/', 'tok'));
    expect(url.pathname).to.equal('/chromium/agent');
  });

  it('URL-encodes the token', () => {
    const url = new URL(
      buildAgentWsUrl('http://localhost:3000', 'a/b c?d&e=1'),
    );
    expect(url.searchParams.get('token')).to.equal('a/b c?d&e=1');
  });

  it('sets proxy=residential when requested', () => {
    const url = new URL(
      buildAgentWsUrl('http://localhost:3000', 'tok', { proxy: 'residential' }),
    );
    expect(url.searchParams.get('proxy')).to.equal('residential');
  });

  it('sets proxy=datacenter when requested', () => {
    const url = new URL(
      buildAgentWsUrl('http://localhost:3000', 'tok', {
        proxy: 'datacenter',
        proxyCountry: 'us',
      }),
    );
    expect(url.searchParams.get('proxy')).to.equal('datacenter');
    expect(url.searchParams.get('proxyCountry')).to.equal('us');
  });

  it('passes country, sticky, and locale-match flags', () => {
    const proxy: ProxyOptions = {
      proxy: 'residential',
      proxyCountry: 'us',
      proxySticky: true,
      proxyLocaleMatch: true,
    };
    const url = new URL(buildAgentWsUrl('http://localhost:3000', 'tok', proxy));
    expect(url.searchParams.get('proxy')).to.equal('residential');
    expect(url.searchParams.get('proxyCountry')).to.equal('us');
    expect(url.searchParams.get('proxySticky')).to.equal('true');
    expect(url.searchParams.get('proxyLocaleMatch')).to.equal('true');
  });

  it('omits sticky when false (server uses presence-only semantics)', () => {
    const url = new URL(
      buildAgentWsUrl('http://localhost:3000', 'tok', {
        proxy: 'residential',
        proxySticky: false,
      }),
    );
    expect(url.searchParams.has('proxySticky')).to.equal(false);
  });

  it('preserves explicit rotating proxy behavior for a persona session', () => {
    const url = new URL(
      buildAgentWsUrl(
        'http://localhost:3000',
        'tok',
        { proxy: 'datacenter', proxySticky: false },
        undefined,
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { emulationOs: 'windows' },
      ),
    );
    expect(url.searchParams.get('proxySticky')).to.equal('false');
  });

  it('preserves explicit rotating proxy behavior for the shipped OS alias', () => {
    const url = new URL(
      buildAgentWsUrl(
        'http://localhost:3000',
        'tok',
        { proxy: 'datacenter', proxySticky: false },
        undefined,
        undefined,
        false,
        undefined,
        undefined,
        'windows',
      ),
    );
    expect(url.searchParams.get('proxySticky')).to.equal('false');
  });

  it('omits locale-match when false (server uses presence-only semantics)', () => {
    const url = new URL(
      buildAgentWsUrl('http://localhost:3000', 'tok', {
        proxy: 'residential',
        proxyLocaleMatch: false,
      }),
    );
    expect(url.searchParams.has('proxyLocaleMatch')).to.equal(false);
  });

  it('passes proxyPreset when set', () => {
    const url = new URL(
      buildAgentWsUrl('http://localhost:3000', 'tok', {
        proxy: 'residential',
        proxyPreset: 'px_amazon01',
      }),
    );
    expect(url.searchParams.get('proxyPreset')).to.equal('px_amazon01');
  });

  it('swaps the scheme case-insensitively (HTTPS://)', () => {
    const url = new URL(buildAgentWsUrl('HTTPS://host.example.com', 'tok'));
    expect(url.protocol).to.equal('wss:');
  });

  it('round-trips externalProxyServer with credentials', () => {
    const ext = 'http://user:pass@host.example.com:8080';
    const url = new URL(
      buildAgentWsUrl('http://localhost:3000', 'tok', {
        externalProxyServer: ext,
      }),
    );
    expect(url.searchParams.get('externalProxyServer')).to.equal(ext);
  });

  it('passes proxyState and proxyCity when set', () => {
    const url = new URL(
      buildAgentWsUrl('http://localhost:3000', 'tok', {
        proxy: 'residential',
        proxyState: 'CA',
        proxyCity: 'Los Angeles',
      }),
    );
    expect(url.searchParams.get('proxyState')).to.equal('CA');
    expect(url.searchParams.get('proxyCity')).to.equal('Los Angeles');
  });

  it('omits profile when not set', () => {
    const url = new URL(buildAgentWsUrl('http://localhost:3000', 'tok'));
    expect(url.searchParams.has('profile')).to.equal(false);
  });

  it('appends profile when set', () => {
    const url = new URL(
      buildAgentWsUrl('http://localhost:3000', 'tok', undefined, 'my-login'),
    );
    expect(url.searchParams.get('profile')).to.equal('my-login');
  });

  it('URL-encodes the profile name', () => {
    const url = new URL(
      buildAgentWsUrl(
        'http://localhost:3000',
        'tok',
        undefined,
        'profile with spaces',
      ),
    );
    expect(url.searchParams.get('profile')).to.equal('profile with spaces');
    expect(url.toString()).to.include('profile=profile+with+spaces');
  });

  it('omits integrationId when not set', () => {
    const url = new URL(buildAgentWsUrl('http://localhost:3000', 'tok'));
    expect(url.searchParams.has('integrationId')).to.equal(false);
    expect(url.searchParams.has('allowedDomains')).to.equal(false);
  });

  it('appends integrationId and JSON-encodes allowedDomains', () => {
    const url = new URL(
      buildAgentWsUrl(
        'http://localhost:3000',
        'tok',
        undefined,
        undefined,
        undefined,
        false,
        'op_int_abc',
        ['https://gymshark.com', 'https://flixbus.co.uk'],
      ),
    );
    expect(url.searchParams.get('integrationId')).to.equal('op_int_abc');
    expect(
      JSON.parse(url.searchParams.get('allowedDomains') as string),
    ).to.deep.equal(['https://gymshark.com', 'https://flixbus.co.uk']);
  });

  it('appends integrationId without allowedDomains when none given', () => {
    const url = new URL(
      buildAgentWsUrl(
        'http://localhost:3000',
        'tok',
        undefined,
        undefined,
        undefined,
        false,
        'op_int_abc',
      ),
    );
    expect(url.searchParams.get('integrationId')).to.equal('op_int_abc');
    expect(url.searchParams.has('allowedDomains')).to.equal(false);
  });

  it('drops integrationId on the compliant surface', () => {
    const url = new URL(
      buildAgentWsUrl(
        'http://localhost:3000',
        'tok',
        undefined,
        undefined,
        undefined,
        true,
        'op_int_abc',
        ['https://gymshark.com'],
      ),
    );
    expect(url.searchParams.has('integrationId')).to.equal(false);
    expect(url.searchParams.has('allowedDomains')).to.equal(false);
  });

  it('preserves the published recording argument while adding persona options', () => {
    const persona = {
      emulationOs: 'windows' as const,
      emulatedDevice: 'pixel-8',
      deviceType: 'tablet' as const,
      screen: '1920x1080',
      deviceScaleFactor: 1.25 as const,
      deviceSlot: 3,
    };
    const full = new URL(
      buildAgentWsUrl(
        'http://localhost:3000',
        'tok',
        undefined,
        undefined,
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        // `record` shipped in v1.26 at this position; persona stays appended.
        true,
        persona,
      ),
    );
    expect(Object.fromEntries(full.searchParams)).to.include({
      emulationOs: 'windows',
      emulatedDevice: 'pixel-8',
      deviceType: 'tablet',
      screen: '1920x1080',
      deviceScaleFactor: '1.25',
      deviceSlot: '3',
      record: 'true',
    });

    const compliant = new URL(
      buildAgentWsUrl(
        'http://localhost:3000',
        'tok',
        undefined,
        undefined,
        undefined,
        true,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        persona,
      ),
    );
    for (const field of Object.keys(persona)) {
      expect(compliant.searchParams.has(field), field).to.equal(false);
    }
  });

  const personaUrl = (persona: PersonaOptions, sessionId?: string) =>
    new URL(
      buildAgentWsUrl(
        'http://localhost:3000',
        'tok',
        undefined,
        undefined,
        sessionId,
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        persona,
      ),
    );

  it('serializes an iOS tablet persona with the token appended once', () => {
    const url = personaUrl({ emulationOs: 'ios', deviceType: 'tablet' });
    expect(Object.fromEntries(url.searchParams)).to.include({
      emulationOs: 'ios',
      deviceType: 'tablet',
      token: 'tok',
    });
    expect(url.searchParams.getAll('token')).to.deep.equal(['tok']);
  });

  it('serializes an Android phone device kind unchanged', () => {
    const url = personaUrl({ emulationOs: 'android', deviceType: 'phone' });
    expect(url.searchParams.get('emulationOs')).to.equal('android');
    expect(url.searchParams.get('deviceType')).to.equal('phone');
  });

  it('percent-encodes a device slug so it cannot add or override parameters', () => {
    const slug = 'iphone-16&token=evil#x';
    const url = personaUrl({ emulationOs: 'ios', emulatedDevice: slug });
    expect(url.searchParams.getAll('token')).to.deep.equal(['tok']);
    expect(url.searchParams.get('emulatedDevice')).to.equal(slug);
    expect(url.href).to.include('%26');
    expect(url.href).to.include('%23');
  });

  it('rejects a device kind while attaching an existing browser', () => {
    expect(() => personaUrl({ deviceType: 'tablet' }, 'sess-123')).to.throw(
      /cannot redefine an attached browser/i,
    );
  });

  it('rejects conflicting OS aliases before serializing the URL', () => {
    expect(() =>
      buildAgentWsUrl(
        'http://localhost:3000',
        'tok',
        undefined,
        undefined,
        undefined,
        false,
        undefined,
        undefined,
        'macos',
        undefined,
        undefined,
        { emulationOs: 'windows' },
      ),
    ).to.throw(PersonaConflictError, /os.*emulationOs/i);
  });

  it('rejects redefining persona while attaching an existing browser', () => {
    expect(() =>
      buildAgentWsUrl(
        'http://localhost:3000',
        'tok',
        undefined,
        undefined,
        'sess-123',
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { emulationOs: 'windows' },
      ),
    ).to.throw(/cannot redefine an attached browser/i);
  });

  it('rejects the legacy OS alias while attaching an existing browser', () => {
    expect(() =>
      buildAgentWsUrl(
        'http://localhost:3000',
        'tok',
        undefined,
        undefined,
        'sess-123',
        false,
        undefined,
        undefined,
        'windows',
      ),
    ).to.throw(PersonaConflictError, /cannot redefine an attached browser/i);
  });

  it('rejects recording while attaching an existing browser', () => {
    expect(() =>
      buildAgentWsUrl(
        'http://localhost:3000',
        'tok',
        undefined,
        undefined,
        'sess-123',
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        true,
      ),
    ).to.throw(/recording.*cannot.*attached browser/i);
  });

  it('skips integrationId when attaching to an existing session', () => {
    const url = new URL(
      buildAgentWsUrl(
        'http://localhost:3000',
        'tok',
        undefined,
        undefined,
        'sess-123',
        false,
        'op_int_abc',
        ['https://gymshark.com'],
      ),
    );
    expect(url.searchParams.get('sessionId')).to.equal('sess-123');
    expect(url.searchParams.has('integrationId')).to.equal(false);
  });

  it('combines profile and proxy params on the same URL', () => {
    const url = new URL(
      buildAgentWsUrl(
        'http://localhost:3000',
        'tok',
        { proxy: 'residential', proxyCountry: 'us' },
        'my-login',
      ),
    );
    expect(url.searchParams.get('proxy')).to.equal('residential');
    expect(url.searchParams.get('proxyCountry')).to.equal('us');
    expect(url.searchParams.get('profile')).to.equal('my-login');
  });

  it('attaches to a creation session by id and omits proxy/profile', () => {
    const url = new URL(
      buildAgentWsUrl(
        'http://localhost:3000',
        'tok',
        { proxy: 'residential', proxyCountry: 'us' },
        'my-login',
        'sess-abc123',
      ),
    );
    expect(url.searchParams.get('sessionId')).to.equal('sess-abc123');
    expect(url.searchParams.get('token')).to.equal('tok');
    // A creation session owns its own proxy/profile from POST /profile.
    expect(url.searchParams.has('proxy')).to.equal(false);
    expect(url.searchParams.has('profile')).to.equal(false);
  });
});

describe('agent-client capability preflight', () => {
  const agentUrl = (proxy?: ProxyOptions, os?: string) =>
    buildAgentWsUrl(
      'https://production.example.com',
      'tok',
      proxy,
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      os,
    );

  afterEach(() => sinon.restore());

  it('does no discovery request for normal flows without requirements', async () => {
    const fetchStub = sinon.stub(globalThis, 'fetch');

    await preflightAgentCapabilities(agentUrl(), []);

    expect(fetchStub.called).to.equal(false);
  });

  it('passes intended route parameters and accepts supported capabilities', async () => {
    const fetchStub = sinon.stub(globalThis, 'fetch').resolves(
      new Response(
        JSON.stringify({
          version: 1,
          route: '/chromium/agent',
          capabilities: { vision: { available: true } },
        }),
      ),
    );

    await preflightAgentCapabilities(
      agentUrl({ proxy: 'datacenter' }, 'macos'),
      ['vision'],
    );

    const url = new URL(fetchStub.firstCall.args[0] as string);
    expect(url.pathname).to.equal('/chromium/agent/capabilities');
    expect(url.searchParams.get('token')).to.equal('tok');
    expect(url.searchParams.get('proxy')).to.equal('datacenter');
    expect(url.searchParams.get('emulationOs')).to.equal('macos');
    const headers = new Headers(fetchStub.firstCall.args[1]?.headers);
    expect(headers.get('x-browserless-mcp-tool')).to.equal('browserless_agent');
  });

  it('keeps HTTPS for an agent URL that was not rewritten to wss', async () => {
    const fetchStub = sinon.stub(globalThis, 'fetch').resolves(
      new Response(
        JSON.stringify({
          version: 1,
          route: '/chromium/agent',
          capabilities: { vision: { available: true } },
        }),
      ),
    );

    await preflightAgentCapabilities(
      'https://production.example.com/chromium/agent?token=tok',
      ['vision'],
    );

    const url = new URL(fetchStub.firstCall.args[0] as string);
    expect(url.protocol).to.equal('https:');
    expect(url.pathname).to.equal('/chromium/agent/capabilities');
  });

  it('fails with the missing capability and the route where it is available', async () => {
    sinon.stub(globalThis, 'fetch').resolves(
      new Response(
        JSON.stringify({
          version: 1,
          route: '/chromium/agent',
          capabilities: {
            'os-spoofing': {
              available: false,
              availableAt: ['/stealth/bql'],
            },
          },
        }),
      ),
    );

    try {
      await preflightAgentCapabilities(agentUrl(), ['os-spoofing']);
      expect.fail('expected capability preflight to fail');
    } catch (err) {
      expect((err as Error).message).to.include('os-spoofing');
      expect((err as Error).message).to.include('/chromium/agent');
      expect((err as Error).message).to.include('/stealth/bql');
    }
  });

  it('reports HTTP plan failures without reflecting the response body', async () => {
    sinon
      .stub(globalThis, 'fetch')
      .resolves(new Response('internal upstream detail', { status: 403 }));

    try {
      await preflightAgentCapabilities(agentUrl(), ['vision']);
      expect.fail('expected capability preflight to fail');
    } catch (err) {
      expect((err as Error).message).to.include('403');
      expect((err as Error).message).to.include('plan');
      expect((err as Error).message).to.not.include('internal upstream detail');
    }
  });

  it('rejects an array-valued capability map', async () => {
    sinon.stub(globalThis, 'fetch').resolves(
      new Response(
        JSON.stringify({
          version: 1,
          route: '/chromium/agent',
          capabilities: [],
        }),
      ),
    );

    try {
      await preflightAgentCapabilities(agentUrl(), ['vision']);
      expect.fail('expected capability preflight to fail');
    } catch (err) {
      expect((err as Error).message).to.include('unsupported manifest');
    }
  });

  it('rejects invalid JSON and tolerates malformed route alternatives', async () => {
    const fetchStub = sinon.stub(globalThis, 'fetch');
    const rejectsWith = async (expected: string) => {
      try {
        await preflightAgentCapabilities(agentUrl(), ['vision']);
        expect.fail('expected capability preflight to fail');
      } catch (err) {
        expect((err as Error).message).to.include(expected);
      }
    };
    fetchStub.onFirstCall().resolves(new Response('{'));
    fetchStub.onSecondCall().resolves(
      new Response(
        JSON.stringify({
          version: 1,
          route: '/chromium/agent',
          capabilities: {
            vision: { available: false, availableAt: '/stealth/bql' },
          },
        }),
      ),
    );

    await rejectsWith('invalid JSON');
    await rejectsWith('not advertised');
  });
});

describe('agent-client proxyFingerprint', () => {
  it('returns empty string for undefined', () => {
    expect(proxyFingerprint(undefined)).to.equal('');
  });

  it('returns empty string for an empty object', () => {
    expect(proxyFingerprint({})).to.equal('');
  });

  it('produces a stable string from the same inputs regardless of key order', () => {
    const a: ProxyOptions = { proxy: 'residential', proxyCountry: 'us' };
    const b: ProxyOptions = { proxyCountry: 'us', proxy: 'residential' };
    expect(proxyFingerprint(a)).to.equal(proxyFingerprint(b));
  });

  it('differs when any field differs', () => {
    const us = proxyFingerprint({ proxy: 'residential', proxyCountry: 'us' });
    const de = proxyFingerprint({ proxy: 'residential', proxyCountry: 'de' });
    expect(us).to.not.equal(de);
  });

  it('differs from no-proxy when only sticky is set', () => {
    expect(proxyFingerprint({ proxySticky: true })).to.not.equal('');
  });

  it('does not include externalProxyServer credentials verbatim', () => {
    const fp = proxyFingerprint({
      externalProxyServer: 'http://user:hunter2@host.example.com:8080',
    });
    expect(fp).to.not.include('hunter2');
    expect(fp).to.not.include('user:');
    expect(fp).to.not.include('host.example.com');
  });

  it('keys distinct externalProxyServer URLs to distinct fingerprints', () => {
    const a = proxyFingerprint({
      externalProxyServer: 'http://u:p@host-a:8080',
    });
    const b = proxyFingerprint({
      externalProxyServer: 'http://u:p@host-b:8080',
    });
    expect(a).to.not.equal(b);
    expect(a).to.not.equal('');
  });

  it('prefixes the proxy segment with NUL so it cannot collide with an mcpSessionId', () => {
    // Session keys are built as `${mcpSessionId}${proxyFingerprint}`. The
    // separator must not appear in either segment, otherwise distinct
    // configs could collide on the same key.
    const fp = proxyFingerprint({ proxy: 'residential' });
    expect(fp.startsWith('\u0000')).to.equal(true);
  });
});

describe('agent-client isRetryableUpgradeError', () => {
  // The retry guard exists so the agent tool doesn't burn a second WS
  // handshake when the server already returned a definitive 4xx.
  it('does not retry on 400/401/403/404/429', () => {
    // 429 is non-retryable: a retry opens another session and stacks more
    // lingering sessions against the same concurrency limit.
    for (const status of [400, 401, 403, 404, 429]) {
      expect(
        isRetryableUpgradeError(new UpgradeError(status, 'msg', 'body')),
        `status=${status}`,
      ).to.equal(false);
    }
  });

  it('retries on 5xx (transient)', () => {
    for (const status of [500, 502, 503]) {
      expect(
        isRetryableUpgradeError(new UpgradeError(status, 'msg', 'body')),
        `status=${status}`,
      ).to.equal(true);
    }
  });

  it('does not retry on ProfileNotFoundError (it is a 404)', () => {
    expect(
      isRetryableUpgradeError(new ProfileNotFoundError('p', 'Not Found', '')),
    ).to.equal(false);
  });

  it('retries on plain errors (network failures, timeouts)', () => {
    expect(isRetryableUpgradeError(new Error('ECONNREFUSED'))).to.equal(true);
  });

  it('does not retry persona conflicts that would destroy the live session', () => {
    expect(isRetryableUpgradeError(new PersonaConflictError())).to.equal(false);
  });
});

// Verbatim error bodies the backend emits. Tests reference these constants
// so the strings stay in sync with production wording and a future divergence
// is visible at a single location.
const SERVER_BODIES = {
  profileNotFound: (name: string) => `Profile "${name}" was not found`,
  reconnectWithProfile:
    '?profile= is not supported on /reconnect — the browser is already running with its original auth state',
  unauthorized: 'Bad or missing authentication.',
  concurrencyLimit:
    'Your plan allows 1 concurrent sessions and 0 queued requests, but both limits have been reached. Possible causes: 1) Your plan has reached maximum capacity, 2) Your token may not have access to this version, 3) Your requests are coming too quickly.',
} as const;

// Responses an upstream proxy may inject instead of forwarding a typed body
// from the backend — empty bodies on `ngx.exit(N)`, an HTML default page when
// the backend is unreachable, or a redirect notice on deprecated endpoints.
const PROXY_BODIES = {
  // Approximation — actual bytes vary by nginx build but always HTML.
  nginxDefault: (status: number, title: string) =>
    `<html>\r\n<head><title>${status} ${title}</title></head>\r\n<body>\r\n<center><h1>${status} ${title}</h1></center>\r\n<hr><center>nginx</center>\r\n</body>\r\n</html>`,
  legacyRedirect:
    'This URL is a legacy endpoint, please use https://production-sfo.browserless.io for REST API calls and wss://production-sfo.browserless.io for library and puppeteer usage. See more at https://docs.browserless.io/overview/connection-urlss',
} as const;

// Run `getOrCreateSession` against an upgrade-rejecting server and return
// the thrown error. Encapsulates the server lifecycle so tests focus on the
// assertion. Throws if the call unexpectedly resolves.
const expectUpgradeReject = async (
  status: number,
  body: string,
  opts: {
    mcpSessionId: string;
    proxy?: ProxyOptions;
    profile?: string;
  },
): Promise<unknown> => {
  const server = await makeRejectingServer(status, body);
  try {
    await getOrCreateSession(
      opts.mcpSessionId,
      server.url,
      'tok',
      opts.proxy,
      opts.profile,
    );
    throw new Error(`expected ${status} upgrade rejection`);
  } catch (err) {
    return err;
  } finally {
    await server.close();
  }
};

describe('agent-client connect (upgrade error handling)', () => {
  it('surfaces a 404 with a profile as ProfileNotFoundError', async () => {
    const err = await expectUpgradeReject(
      404,
      SERVER_BODIES.profileNotFound('ghost'),
      // Distinct mcpSessionId per test so session-cache state from a prior
      // test cannot mask a fresh connect attempt.
      { mcpSessionId: 'mcp-404', profile: 'ghost' },
    );
    expect(err).to.be.instanceOf(ProfileNotFoundError);
    expect((err as ProfileNotFoundError).profile).to.equal('ghost');
    // Server body is forwarded verbatim — locks in the contract that the
    // tool layer renders the server's message rather than a wrapper.
    expect((err as Error).message).to.equal(
      SERVER_BODIES.profileNotFound('ghost'),
    );
  });

  it('surfaces a 404 without a profile as a generic UpgradeError', async () => {
    const err = await expectUpgradeReject(404, 'Not Found', {
      mcpSessionId: 'mcp-404-noprofile',
    });
    expect(err).to.be.instanceOf(UpgradeError);
    expect(err).to.not.be.instanceOf(ProfileNotFoundError);
    expect((err as UpgradeError).statusCode).to.equal(404);
  });

  it('surfaces a 401 with the verbatim server auth body', async () => {
    const err = await expectUpgradeReject(401, SERVER_BODIES.unauthorized, {
      mcpSessionId: 'mcp-401',
    });
    expect(err).to.be.instanceOf(UpgradeError);
    expect((err as UpgradeError).statusCode).to.equal(401);
    expect((err as UpgradeError).body).to.equal(SERVER_BODIES.unauthorized);
  });

  it('surfaces a 400 (?profile= on /reconnect rejection) verbatim', async () => {
    const err = await expectUpgradeReject(
      400,
      SERVER_BODIES.reconnectWithProfile,
      { mcpSessionId: 'mcp-400', profile: 'p' },
    );
    expect(err).to.be.instanceOf(UpgradeError);
    expect((err as UpgradeError).statusCode).to.equal(400);
    expect((err as UpgradeError).body).to.equal(
      SERVER_BODIES.reconnectWithProfile,
    );
  });

  it('surfaces a 429 with the verbatim concurrency-limit message', async () => {
    const err = await expectUpgradeReject(429, SERVER_BODIES.concurrencyLimit, {
      mcpSessionId: 'mcp-429',
    });
    expect(err).to.be.instanceOf(UpgradeError);
    expect((err as UpgradeError).statusCode).to.equal(429);
    expect((err as UpgradeError).body).to.equal(SERVER_BODIES.concurrencyLimit);
  });

  it('handles a proxy-injected empty-body 401 without crashing', async () => {
    const err = await expectUpgradeReject(401, '', {
      mcpSessionId: 'mcp-lb-401',
    });
    expect(err).to.be.instanceOf(UpgradeError);
    expect((err as UpgradeError).statusCode).to.equal(401);
    expect((err as UpgradeError).body).to.equal('');
  });

  it('handles a proxy-injected empty-body 429 without crashing', async () => {
    const err = await expectUpgradeReject(429, '', {
      mcpSessionId: 'mcp-lb-429',
    });
    expect(err).to.be.instanceOf(UpgradeError);
    expect((err as UpgradeError).statusCode).to.equal(429);
    expect((err as UpgradeError).body).to.equal('');
  });

  it('surfaces a legacy-endpoint 403 with the redirect message body', async () => {
    const err = await expectUpgradeReject(403, PROXY_BODIES.legacyRedirect, {
      mcpSessionId: 'mcp-lb-403',
    });
    expect(err).to.be.instanceOf(UpgradeError);
    expect((err as UpgradeError).statusCode).to.equal(403);
    expect((err as UpgradeError).body).to.equal(PROXY_BODIES.legacyRedirect);
  });

  it('preserves an nginx default HTML body verbatim on the typed error', async () => {
    // The typed error holds the body unchanged — formatConnectError is
    // responsible for HTML cleanup at render time.
    const html = PROXY_BODIES.nginxDefault(502, 'Bad Gateway');
    const err = await expectUpgradeReject(502, html, {
      mcpSessionId: 'mcp-lb-502',
    });
    expect(err).to.be.instanceOf(UpgradeError);
    expect((err as UpgradeError).statusCode).to.equal(502);
    expect((err as UpgradeError).body).to.include('<html>');
    expect((err as UpgradeError).body).to.include('nginx');
  });

  it('caps a runaway upgrade body so a misbehaving server cannot OOM us', async () => {
    // 1 MiB of body — well above the 64 KiB internal cap. Confirms we
    // truncate, append the marker, and still surface a typed error rather
    // than buffering the whole payload.
    const huge = 'x'.repeat(1024 * 1024);
    const err = await expectUpgradeReject(500, huge, {
      mcpSessionId: 'mcp-oom',
    });
    expect(err).to.be.instanceOf(UpgradeError);
    expect((err as UpgradeError).statusCode).to.equal(500);
    expect((err as UpgradeError).body).to.include('truncated');
    // The buffered payload is bounded by the cap; the marker adds a small
    // fixed overhead (~35 bytes) — assert against a generous ceiling.
    expect((err as UpgradeError).body.length).to.be.lessThan(64 * 1024 + 128);
  });

  // The cap is enforced on raw wire bytes including the leading CRLF the
  // rejector emits between headers and body. Account for that 2-byte
  // overhead so the boundary cases hit `total == cap` and `total == cap + 1`.
  const WIRE_OVERHEAD = 2;

  it('passes a body sized to the cap through without truncating', async () => {
    const exact = 'x'.repeat(64 * 1024 - WIRE_OVERHEAD);
    const err = await expectUpgradeReject(500, exact, {
      mcpSessionId: 'mcp-cap-exact',
    });
    expect(err).to.be.instanceOf(UpgradeError);
    expect((err as UpgradeError).body).to.not.include('truncated');
    // After trim() strips the leading CRLF artifact, only the body remains.
    expect((err as UpgradeError).body.length).to.equal(
      64 * 1024 - WIRE_OVERHEAD,
    );
  });

  it('truncates a body one byte over the cap', async () => {
    const justOver = 'x'.repeat(64 * 1024 - WIRE_OVERHEAD + 1);
    const err = await expectUpgradeReject(500, justOver, {
      mcpSessionId: 'mcp-cap-plus-one',
    });
    expect(err).to.be.instanceOf(UpgradeError);
    expect((err as UpgradeError).body).to.include('truncated');
  });

  it('does not hang when the server sends headers and stalls the body', async () => {
    // Regression: connect() previously cleared the 30s timer before
    // readUpgradeError started, so a server that promises a body
    // (Content-Length) but never sends it would leave the promise pending
    // forever. Fake only setTimeout/clearTimeout so the WS handshake's
    // setImmediate-based scheduling is untouched, and tick the fake clock
    // past the 10s body-read timeout.
    const server = await makeStallingServer(503);
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout'],
    });
    try {
      const errPromise = getOrCreateSession(
        'mcp-stall',
        server.url,
        'tok',
      ).catch((e: unknown) => e);
      // Yield until the unexpected-response handler runs and arms the
      // body-read setTimeout. A few microtask-flushes are enough — the WS
      // handshake itself completes via I/O events, not fake-timer scheduling.
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setImmediate(r));
      }
      await clock.tickAsync(11_000);
      const err = await errPromise;
      expect(err).to.be.instanceOf(UpgradeError);
      expect((err as UpgradeError).statusCode).to.equal(503);
      expect((err as UpgradeError).body).to.include('timed out');
    } finally {
      clock.restore();
      await server.close();
    }
  });
});

describe('agent-client bare-call isolation', () => {
  const bare = (sid: string | undefined, url: string) =>
    getOrCreateSession(sid, url, 'tok');
  const echo = (
    sid: string | undefined,
    url: string,
    handle: string,
    record?: boolean,
  ) =>
    getOrCreateSession(
      sid,
      url,
      'tok',
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      undefined,
      handle,
      undefined,
      undefined,
      undefined,
      undefined,
      record,
    );

  // Regression: tasks in one conversation hashed to one key, so every task after
  // the first landed on the same browser AND page, each goto clobbering the others.
  it('gives every bare caller its own browser, sequential or concurrent', async () => {
    const server = await makeAcceptingServer();
    try {
      // Never timing-dependent: a browser idle between commands was reusable too.
      const first = await bare('mcp-parallel', server.url);
      const second = await bare('mcp-parallel', server.url);
      expect(second.ws).to.not.equal(first.ws);
      expect(second.handle).to.not.equal(first.handle);

      // Concurrent bare calls: no shared in-flight creation either.
      const [a, b, c] = await Promise.all([
        bare('mcp-parallel', server.url),
        bare('mcp-parallel', server.url),
        bare('mcp-parallel', server.url),
      ]);
      const sockets = new Set([first.ws, second.ws, a.ws, b.ws, c.ws]);
      expect(sockets.size).to.equal(5);
    } finally {
      await server.close();
    }
  });

  // stdio had no MCP session id, so its key was one process-wide slot — the worst
  // case for parallel workers sharing a server process.
  it('isolates bare callers on stdio, which has no MCP session id', async () => {
    const server = await makeAcceptingServer();
    try {
      const [a, b] = await Promise.all([
        bare(undefined, server.url),
        bare(undefined, server.url),
      ]);
      expect(a.ws).to.not.equal(b.ws);
    } finally {
      await server.close();
    }
  });

  it('returns the same browser whenever its handle is echoed back', async () => {
    const server = await makeAcceptingServer();
    try {
      const opened = await bare('mcp-echo', server.url);
      const resumed = await echo('mcp-echo', server.url, opened.handle);
      expect(resumed.ws).to.equal(opened.ws);

      // Continuity follows the handle, not the MCP session id — remote clients
      // mint a fresh id per turn, and stdio never had one.
      const churned = await echo('mcp-echo-2', server.url, opened.handle);
      expect(churned.ws).to.equal(opened.ws);
      const onStdio = await echo(undefined, server.url, opened.handle);
      expect(onStdio.ws).to.equal(opened.ws);
    } finally {
      await server.close();
    }
  });

  it('rejects enabling recording on an existing unrecorded session', async () => {
    const server = await makeAcceptingServer();
    try {
      const unrecorded = await bare('mcp-record-off', server.url);
      expect(
        (await echo('mcp-record-off-2', server.url, unrecorded.handle, false))
          .ws,
      ).to.equal(unrecorded.ws);

      const enableError = await echo(
        'mcp-record-off-3',
        server.url,
        unrecorded.handle,
        true,
      ).catch((error: unknown) => error);
      expect(enableError).to.be.instanceOf(PersonaConflictError);
      expect((enableError as Error).message).to.match(/recording.*fixed/i);
    } finally {
      await server.close();
    }
  });

  it('retains persona on an echoed handle and rejects a conflicting persona', async () => {
    const server = await makeAcceptingServer();
    try {
      const opened = await getOrCreateSession(
        'mcp-persona',
        server.url,
        'tok',
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { emulationOs: 'windows', screen: '1920x1080' },
      );
      const resumed = await getOrCreateSession(
        'mcp-persona-2',
        server.url,
        'tok',
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        undefined,
        opened.handle,
      );
      expect(resumed.ws).to.equal(opened.ws);
      expect(resumed.persona).to.deep.equal({
        emulationOs: 'windows',
        screen: '1920x1080',
      });

      let thrown: unknown;
      try {
        await getOrCreateSession(
          'mcp-persona-2',
          server.url,
          'tok',
          undefined,
          undefined,
          undefined,
          undefined,
          false,
          undefined,
          opened.handle,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          { emulationOs: 'macos' },
        );
      } catch (error) {
        thrown = error;
      }
      expect((thrown as Error).message).to.match(/fixed when.*opens/i);
    } finally {
      await server.close();
    }
  });

  it('retains the profile on an echoed handle and rejects a conflicting profile', async () => {
    const server = await makeAcceptingServer();
    try {
      const opened = await getOrCreateSession(
        'mcp-profile',
        server.url,
        'tok',
        undefined,
        'my-profile',
      );
      expect(opened.profile).to.equal('my-profile');

      // Omitting `profile` on a follow-up must reconnect to the same hydrated
      // session, not silently open a blank, un-hydrated one.
      const resumed = await getOrCreateSession(
        'mcp-profile-2',
        server.url,
        'tok',
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        undefined,
        opened.handle,
      );
      expect(resumed.ws).to.equal(opened.ws);
      expect(resumed.profile).to.equal('my-profile');

      let thrown: unknown;
      try {
        await getOrCreateSession(
          'mcp-profile-2',
          server.url,
          'tok',
          undefined,
          'other-profile',
          undefined,
          undefined,
          false,
          undefined,
          opened.handle,
        );
      } catch (error) {
        thrown = error;
      }
      expect(thrown).to.be.instanceOf(PersonaConflictError);
      expect((thrown as Error).message).to.match(/profile is fixed/i);
    } finally {
      await server.close();
    }
  });

  it('clears the retained profile on close so the handle can reopen with a new profile', async () => {
    const server = await makeAcceptingServer();
    try {
      const opened = await getOrCreateSession(
        'mcp-close-profile',
        server.url,
        'tok',
        undefined,
        'first-profile',
      );
      closeSession(
        'mcp-close-profile',
        'tok',
        undefined,
        undefined,
        undefined,
        undefined,
        opened.handle,
      );

      // After an explicit close the retained profile must not linger, or the
      // reopened handle would reject or silently inherit the old profile.
      const reopened = await getOrCreateSession(
        'mcp-close-profile-2',
        server.url,
        'tok',
        undefined,
        'second-profile',
        undefined,
        undefined,
        false,
        undefined,
        opened.handle,
      );
      expect(reopened.ws).to.not.equal(opened.ws);
      expect(reopened.profile).to.equal('second-profile');
    } finally {
      await server.close();
    }
  });

  it('retains the profile when a dropped session is recreated by handle', async () => {
    const server = await makeAcceptingServer();
    try {
      const opened = await getOrCreateSession(
        'mcp-dropped-profile',
        server.url,
        'tok',
        undefined,
        'dropped-profile',
        undefined,
        undefined,
        false,
        undefined,
        'dropped-profile-handle',
      );
      const closed = new Promise<void>((resolve) =>
        opened.ws.once('close', () => resolve()),
      );
      opened.ws.terminate();
      await closed;

      const resumed = await getOrCreateSession(
        'mcp-dropped-profile-2',
        server.url,
        'tok',
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        undefined,
        'dropped-profile-handle',
      );
      expect(resumed.profile).to.equal('dropped-profile');
      const reconnectUrl = new URL(server.upgradeUrls()[1]!, server.url);
      expect(reconnectUrl.searchParams.get('profile')).to.equal(
        'dropped-profile',
      );
    } finally {
      await server.close();
    }
  });

  it('keeps a proxy-backed persona when only the handle is repeated', async () => {
    const server = await makeAcceptingServer();
    try {
      const opened = await getOrCreateSession(
        'mcp-proxy-persona',
        server.url,
        'tok',
        { proxy: 'datacenter', proxyCountry: 'us' },
        undefined,
        undefined,
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { emulationOs: 'windows' },
      );
      const resumed = await getOrCreateSession(
        'mcp-proxy-persona-follow-up',
        server.url,
        'tok',
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        undefined,
        opened.handle,
      );

      expect(resumed.ws).to.equal(opened.ws);
      expect(resumed.persona).to.deep.equal({ emulationOs: 'windows' });
    } finally {
      await server.close();
    }
  });

  it('retains proxy routing when a dropped session is recreated by handle', async () => {
    const server = await makeAcceptingServer();
    try {
      const opened = await getOrCreateSession(
        'mcp-dropped-proxy',
        server.url,
        'tok',
        { proxy: 'datacenter', proxyCountry: 'us' },
        undefined,
        undefined,
        undefined,
        false,
        undefined,
        'dropped-proxy-handle',
      );
      const closed = new Promise<void>((resolve) =>
        opened.ws.once('close', () => resolve()),
      );
      opened.ws.terminate();
      await closed;

      const resumed = await getOrCreateSession(
        'mcp-dropped-proxy-2',
        server.url,
        'tok',
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        undefined,
        'dropped-proxy-handle',
      );

      expect(resumed.proxy).to.deep.equal({
        proxy: 'datacenter',
        proxyCountry: 'us',
      });
      const reconnectUrl = new URL(server.upgradeUrls()[1]!, server.url);
      expect(reconnectUrl.searchParams.get('proxy')).to.equal('datacenter');
      expect(reconnectUrl.searchParams.get('proxyCountry')).to.equal('us');
    } finally {
      await server.close();
    }
  });

  it('retains a no-proxy configuration when a dropped session is recreated', async () => {
    const server = await makeAcceptingServer();
    try {
      const opened = await bare('mcp-dropped-no-proxy', server.url);
      const closed = new Promise<void>((resolve) =>
        opened.ws.once('close', () => resolve()),
      );
      opened.ws.terminate();
      await closed;

      const changedProxy = await getOrCreateSession(
        'mcp-dropped-no-proxy-2',
        server.url,
        'tok',
        { proxy: 'datacenter' },
        undefined,
        undefined,
        undefined,
        false,
        undefined,
        opened.handle,
      ).catch((error: unknown) => error);
      expect(changedProxy).to.be.instanceOf(PersonaConflictError);
      expect((changedProxy as Error).message).to.match(/proxy.*fixed/i);

      const resumed = await echo(
        'mcp-dropped-no-proxy-3',
        server.url,
        opened.handle,
      );
      expect(resumed.proxy).to.equal(undefined);
      expect(
        new URL(server.upgradeUrls()[1]!, server.url).searchParams.has('proxy'),
      ).to.equal(false);
    } finally {
      await server.close();
    }
  });

  it('rejects a proxy change for an echoed session handle', async () => {
    const server = await makeAcceptingServer();
    try {
      const opened = await getOrCreateSession(
        'mcp-proxy-conflict',
        server.url,
        'tok',
        { proxy: 'datacenter' },
        undefined,
        undefined,
        undefined,
        false,
        undefined,
        'proxy-conflict-handle',
      );

      let thrown: unknown;
      try {
        await getOrCreateSession(
          'mcp-proxy-conflict-2',
          server.url,
          'tok',
          { proxy: 'residential' },
          undefined,
          undefined,
          undefined,
          false,
          undefined,
          opened.handle,
        );
      } catch (error) {
        thrown = error;
      }

      expect((thrown as Error).message).to.match(/proxy.*fixed/i);
    } finally {
      await server.close();
    }
  });

  it('retains persona when a dropped socket is recreated by handle', async () => {
    const server = await makeAcceptingServer();
    try {
      const opened = await getOrCreateSession(
        'mcp-dropped-persona',
        server.url,
        'tok',
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        undefined,
        'dropped-persona-handle',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { emulationOs: 'windows', screen: '1920x1080' },
      );
      const closed = new Promise<void>((resolve) =>
        opened.ws.once('close', () => resolve()),
      );
      opened.ws.terminate();
      await closed;

      const resumed = await getOrCreateSession(
        'mcp-dropped-persona-2',
        server.url,
        'tok',
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        undefined,
        'dropped-persona-handle',
      );

      expect(resumed.ws).to.not.equal(opened.ws);
      expect(resumed.persona).to.deep.equal({
        emulationOs: 'windows',
        screen: '1920x1080',
      });
      const reconnectUrl = new URL(server.upgradeUrls()[1]!, server.url);
      expect(reconnectUrl.searchParams.get('emulationOs')).to.equal('windows');
      expect(reconnectUrl.searchParams.get('screen')).to.equal('1920x1080');
    } finally {
      await server.close();
    }
  });

  const openByHandle = (
    url: string,
    mcpSessionId: string,
    handle: string,
    persona?: PersonaOptions,
  ) =>
    getOrCreateSession(
      mcpSessionId,
      url,
      'tok',
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      undefined,
      handle,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      persona,
    );

  it('retains an iOS tablet persona across a dropped socket and rejects a conflicting kind', async () => {
    const server = await makeAcceptingServer();
    const reopen = (mcpSessionId: string, persona?: PersonaOptions) =>
      openByHandle(server.url, mcpSessionId, 'dropped-ios-handle', persona);
    try {
      const opened = await reopen('mcp-dropped-ios', {
        emulationOs: 'ios',
        deviceType: 'tablet',
      });
      const closed = new Promise<void>((resolve) =>
        opened.ws.once('close', () => resolve()),
      );
      opened.ws.terminate();
      await closed;

      const resumed = await reopen('mcp-dropped-ios-2');
      expect(resumed.ws).to.not.equal(opened.ws);
      expect(resumed.persona).to.deep.equal({
        emulationOs: 'ios',
        deviceType: 'tablet',
      });
      const reconnectUrl = new URL(server.upgradeUrls()[1]!, server.url);
      expect(reconnectUrl.searchParams.get('emulationOs')).to.equal('ios');
      expect(reconnectUrl.searchParams.get('deviceType')).to.equal('tablet');

      let thrown: unknown;
      try {
        await reopen('mcp-dropped-ios-2', {
          emulationOs: 'ios',
          deviceType: 'phone',
        });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).to.be.instanceOf(PersonaConflictError);
    } finally {
      await server.close();
    }
  });

  it('treats an explicit phone kind as the default for a mobile session', async () => {
    const server = await makeAcceptingServer();
    const call = (
      mcpSessionId: string,
      handle: string,
      persona: PersonaOptions,
    ) => openByHandle(server.url, mcpSessionId, handle, persona);
    try {
      for (const emulationOs of ['ios', 'android'] as const) {
        const handle = `default-phone-${emulationOs}`;
        const opened = await call(`mcp-${handle}`, handle, { emulationOs });
        const resumed = await call(`mcp-${handle}-2`, handle, {
          emulationOs,
          deviceType: 'phone',
        });
        expect(resumed.ws, emulationOs).to.equal(opened.ws);
      }

      let thrown: unknown;
      try {
        await call('mcp-default-phone-ios-3', 'default-phone-ios', {
          emulationOs: 'ios',
          deviceType: 'tablet',
        });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).to.be.instanceOf(PersonaConflictError);
    } finally {
      await server.close();
    }
  });

  it('retains the shipped OS alias when a dropped socket is recreated by handle', async () => {
    const server = await makeAcceptingServer();
    try {
      const opened = await getOrCreateSession(
        'mcp-dropped-os',
        server.url,
        'tok',
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        undefined,
        'dropped-os-handle',
        undefined,
        undefined,
        'windows',
      );
      const closed = new Promise<void>((resolve) =>
        opened.ws.once('close', () => resolve()),
      );
      opened.ws.terminate();
      await closed;

      const resumed = await getOrCreateSession(
        'mcp-dropped-os-2',
        server.url,
        'tok',
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        undefined,
        'dropped-os-handle',
      );

      expect(resumed.persona).to.deep.equal({ emulationOs: 'windows' });
      const reconnectUrl = new URL(server.upgradeUrls()[1]!, server.url);
      expect(reconnectUrl.searchParams.get('emulationOs')).to.equal('windows');
    } finally {
      await server.close();
    }
  });

  it('rejects a conflicting persona while sharing an in-flight creation', async () => {
    const server = await makeAcceptingServer(25);
    try {
      const open = (mcpSessionId: string, emulationOs: 'windows' | 'macos') =>
        getOrCreateSession(
          mcpSessionId,
          server.url,
          'tok',
          undefined,
          undefined,
          undefined,
          undefined,
          false,
          undefined,
          'shared-pending-persona',
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          { emulationOs },
        );

      const windows = open('mcp-pending-a', 'windows');
      const macos = open('mcp-pending-b', 'macos').catch(
        (error: unknown) => error,
      );
      expect((await windows).persona).to.deep.equal({
        emulationOs: 'windows',
      });
      expect(await macos).to.be.instanceOf(PersonaConflictError);
    } finally {
      await server.close();
    }
  });

  it('rejects a recording-mode change while sharing an in-flight creation', async () => {
    const server = await makeAcceptingServer(25);
    try {
      const unrecorded = echo(
        'mcp-pending-record-a',
        server.url,
        'shared-pending-record',
        false,
      );
      const recorded = echo(
        'mcp-pending-record-b',
        server.url,
        'shared-pending-record',
        true,
      ).catch((error: unknown) => error);

      expect((await unrecorded).record).to.equal(false);
      expect(await recorded).to.be.instanceOf(PersonaConflictError);
    } finally {
      await server.close();
    }
  });

  it('rejects a conflicting proxy while sharing an in-flight creation', async () => {
    const server = await makeAcceptingServer(25);
    try {
      const open = (
        mcpSessionId: string,
        proxy: 'residential' | 'datacenter',
      ) =>
        getOrCreateSession(
          mcpSessionId,
          server.url,
          'tok',
          { proxy },
          undefined,
          undefined,
          undefined,
          false,
          undefined,
          'shared-pending-proxy',
        );

      const residential = open('mcp-pending-proxy-a', 'residential');
      const datacenter = open('mcp-pending-proxy-b', 'datacenter').catch(
        (error: unknown) => error,
      );
      expect((await residential).proxy).to.deep.equal({
        proxy: 'residential',
      });
      expect(await datacenter).to.be.instanceOf(PersonaConflictError);
    } finally {
      await server.close();
    }
  });

  it('rejects a conflicting profile while sharing an in-flight creation', async () => {
    const server = await makeAcceptingServer(25);
    try {
      const open = (mcpSessionId: string, profile: string) =>
        getOrCreateSession(
          mcpSessionId,
          server.url,
          'tok',
          undefined,
          profile,
          undefined,
          undefined,
          false,
          undefined,
          'shared-pending-profile',
        );

      const first = open('mcp-pending-profile-a', 'first-profile');
      const second = open('mcp-pending-profile-b', 'second-profile').catch(
        (error: unknown) => error,
      );
      expect((await first).profile).to.equal('first-profile');
      expect(await second).to.be.instanceOf(PersonaConflictError);
    } finally {
      await server.close();
    }
  });

  it('rejects persona before allocating a profile-creation session', async () => {
    const fetchStub = sinon.stub(globalThis, 'fetch').resolves(
      new Response(JSON.stringify({ id: 'created-profile' }), {
        status: 200,
      }),
    );
    try {
      let thrown: unknown;
      try {
        await getOrCreateSession(
          'mcp-create-profile-persona',
          'http://127.0.0.1:1',
          'tok',
          undefined,
          undefined,
          { name: 'demo' },
          undefined,
          false,
          undefined,
          'profile-persona-handle',
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          { emulationOs: 'windows', screen: '1920x1080' },
        );
      } catch (error) {
        thrown = error;
      }
      expect(thrown).to.be.instanceOf(PersonaConflictError);
      expect(fetchStub.called).to.equal(false);
    } finally {
      fetchStub.restore();
    }
  });

  it('rejects recording before allocating a profile-creation session', async () => {
    const fetchStub = sinon.stub(globalThis, 'fetch').resolves(
      new Response(JSON.stringify({ id: 'created-profile' }), {
        status: 200,
      }),
    );
    try {
      let thrown: unknown;
      try {
        await getOrCreateSession(
          'mcp-create-profile-recording',
          'http://127.0.0.1:1',
          'tok',
          undefined,
          undefined,
          { name: 'demo' },
          undefined,
          false,
          undefined,
          'profile-recording-handle',
          undefined,
          undefined,
          undefined,
          undefined,
          true,
        );
      } catch (error) {
        thrown = error;
      }
      expect(thrown).to.be.instanceOf(PersonaConflictError);
      expect((thrown as Error).message).to.match(
        /recording.*cannot.*profile creation/i,
      );
      expect(fetchStub.called).to.equal(false);
    } finally {
      fetchStub.restore();
    }
  });

  it('rejects the legacy OS alias before attaching an existing browser', async () => {
    const thrown = await getOrCreateSession(
      'mcp-attach-os',
      'http://127.0.0.1:1',
      'tok',
      undefined,
      undefined,
      undefined,
      'sess-123',
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      'windows',
    ).catch((error: unknown) => error);

    expect(thrown).to.be.instanceOf(PersonaConflictError);
    expect((thrown as Error).message).to.match(
      /cannot redefine an attached browser/i,
    );
  });

  it('keeps an echoed handle scoped to its own token', async () => {
    const server = await makeAcceptingServer();
    try {
      const mine = await bare('mcp-tok', server.url);
      const theirs = await getOrCreateSession(
        'mcp-tok',
        server.url,
        'other-token',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        mine.handle,
      );
      expect(theirs.ws).to.not.equal(mine.ws);
    } finally {
      await server.close();
    }
  });

  it('keeps an echoed handle scoped to its OAuth user', async () => {
    const server = await makeAcceptingServer();
    try {
      const mine = await getOrCreateSession(
        'mcp-user-a',
        server.url,
        'shared-token',
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        'user-a',
      );
      const theirs = await getOrCreateSession(
        'mcp-user-b',
        server.url,
        'shared-token',
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        undefined,
        mine.handle,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        'user-b',
      );
      expect(theirs.ws).to.not.equal(mine.ws);
      expect(
        getActiveSessionByHandle(
          mine.handle,
          server.url,
          'shared-token',
          'user-b',
        ),
      ).to.equal(theirs);
      expect(
        getActiveSessionByHandle(
          mine.handle,
          server.url,
          'shared-token',
          'user-a',
        ),
      ).to.equal(mine);
    } finally {
      await server.close();
    }
  });
});

describe('agent-client session-cache isolation', () => {
  const open = (sid: string, url: string, record?: boolean, handle?: string) =>
    getOrCreateSession(
      sid,
      url,
      'tok',
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      undefined,
      handle,
      undefined,
      undefined,
      undefined,
      undefined,
      record,
    );

  it('keeps distinct sessions for the same mcpSessionId+token with different profiles', async () => {
    const server = await makeAcceptingServer();
    try {
      const sidA = 'mcp-iso';
      const sessA = await getOrCreateSession(
        sidA,
        server.url,
        'tok',
        undefined,
        'profile-a',
      );
      const sessB = await getOrCreateSession(
        sidA,
        server.url,
        'tok',
        undefined,
        'profile-b',
      );
      // Two distinct WebSockets — a shared cache entry would re-hydrate
      // profile-A state into a profile-B request.
      expect(sessA.ws).to.not.equal(sessB.ws);
      expect(sessA.profile).to.equal('profile-a');
      expect(sessB.profile).to.equal('profile-b');

      // The handle carries the session, not the profile name: a bare re-ask would
      // open a third browser (see bare-call isolation).
      const sessAAgain = await getOrCreateSession(
        sidA,
        server.url,
        'tok',
        undefined,
        'profile-a',
        undefined,
        undefined,
        undefined,
        undefined,
        sessA.handle,
      );
      expect(sessAAgain.ws).to.equal(sessA.ws);
    } finally {
      await server.close();
    }
  });

  it('reuses a recorded session when record is omitted', async () => {
    const server = await makeAcceptingServer();
    try {
      const recorded = await open('mcp-record-reuse', server.url, true);
      const reused = await open(
        'mcp-record-reuse-2',
        server.url,
        undefined,
        recorded.handle,
      );

      expect(reused.ws).to.equal(recorded.ws);
    } finally {
      await server.close();
    }
  });

  it('closes a recorded session when record is omitted', async () => {
    const server = await makeAcceptingServer();
    try {
      const sid = 'mcp-record-close';
      const recorded = await open(sid, server.url, true);
      closeSession(
        'mcp-record-close-2',
        'tok',
        undefined,
        undefined,
        undefined,
        undefined,
        recorded.handle,
      );

      expect(
        (await open(sid, server.url, true, recorded.handle)).ws,
      ).to.not.equal(recorded.ws);
    } finally {
      await server.close();
    }
  });

  for (const [initial, requested] of [
    [false, true],
    [true, false],
  ] as const) {
    it(`rejects an explicit record=${requested} change on a record=${initial} session`, async () => {
      const server = await makeAcceptingServer();
      try {
        const existing = await open(
          `mcp-record-${initial}`,
          server.url,
          initial,
        );
        const error = await open(
          `mcp-record-${requested}`,
          server.url,
          requested,
          existing.handle,
        ).catch((caught: unknown) => caught);

        expect(error).to.be.instanceOf(Error);
        expect((error as Error).message).to.match(/recording mode/i);
        expect(isRetryableUpgradeError(error)).to.equal(false);
      } finally {
        await server.close();
      }
    });
  }
});

describe('agent-client session handle', () => {
  for (const concurrent of [false, true]) {
    it(`does not substitute a fresh browser for an attach or profile-creation target during ${concurrent ? 'pending' : 'cached'} reuse`, async () => {
      const server = await makeRespondingServer(() => ({}));
      try {
        const creation = getOrCreateSession(
          'attach-owner',
          server.url,
          'tok',
          undefined,
          undefined,
          undefined,
          undefined,
          false,
          undefined,
          'attach:target',
        );
        if (!concurrent) await creation;
        const attempts = [
          getOrCreateSession(
            'attach-request',
            server.url,
            'tok',
            undefined,
            undefined,
            undefined,
            'target',
          ),
          getOrCreateSession(
            'profile-request',
            server.url,
            'tok',
            undefined,
            undefined,
            { name: 'target' },
            undefined,
            false,
            undefined,
            'attach:target',
          ),
        ].map((attempt) => attempt.catch((error: unknown) => error));
        for (const result of await Promise.all(attempts))
          expect(result).to.be.instanceOf(PersonaConflictError);
        const original = await creation;
        expect(
          getActiveSessionByHandle('attach:target', server.url, 'tok'),
        ).to.equal(original);
        expect(server.hits()).to.equal(1);
        await closeSessionByHandle(original.handle, 'tok');
      } finally {
        await server.close();
      }
    });
  }

  it('keys attached conversations by the header regardless of echo or MCP session id', () => {
    const canonical = getSessionKey(
      'a',
      'tok',
      undefined,
      undefined,
      undefined,
      'sid',
      'attach:sid',
    );
    expect(canonical).to.include('conv#attach:sid');
    expect(canonical).to.include('attach#sid');
    for (const mcpId of ['a', 'b']) {
      for (const echo of [undefined, 'attach:sid', 'attach:sidX', 's:other']) {
        expect(
          getSessionKey(
            mcpId,
            'tok',
            undefined,
            undefined,
            undefined,
            'sid',
            echo,
          ),
        ).to.equal(canonical);
      }
    }
  });

  it('reuses one attached socket despite corrupt and foreign echoes', async () => {
    const server = await makeRespondingServer(() => ({ ok: true }));
    try {
      const first = await getOrCreateSession(
        'attach-a',
        server.url,
        'tok',
        undefined,
        undefined,
        undefined,
        'reuse-browser',
      );
      for (const echo of [
        'attach:reuse-browseX',
        's:other',
        '',
        's:\u0000bad',
      ]) {
        const next = await getOrCreateSession(
          'attach-b',
          server.url,
          'tok',
          undefined,
          undefined,
          undefined,
          'reuse-browser',
          false,
          undefined,
          echo,
        );
        expect(next).to.equal(first);
        expect((await send(next, 'getCookies')).result).to.deep.equal({
          ok: true,
        });
        expect(server.hits()).to.equal(1);
      }
    } finally {
      await server.close();
    }
  });

  const key = (
    handle: string,
    token = 'tok',
    sid: string | undefined = 'mcp-1',
  ) =>
    getSessionKey(
      sid,
      token,
      undefined,
      undefined,
      undefined,
      undefined,
      handle,
    );

  it('keys the same handle to one browser regardless of the MCP session id', () => {
    expect(key('handle-1', 'tok', 'mcp-1')).to.equal(
      key('handle-1', 'tok', 'mcp-2'),
    );
  });

  it('scopes an echoed handle to its token so it cannot cross accounts', () => {
    expect(key('handle-1', 'tok-a')).to.not.equal(key('handle-1', 'tok-b'));
  });

  it('scopes an echoed handle to its OAuth user under a shared account token', () => {
    const userKey = (userId: string) =>
      getSessionKey(
        'mcp-1',
        'shared-token',
        undefined,
        undefined,
        undefined,
        undefined,
        'handle-1',
        undefined,
        undefined,
        userId,
      );
    expect(userKey('user-a')).to.not.equal(userKey('user-b'));
  });

  it('still separates conversations that echo different handles', () => {
    expect(key('handle-1')).to.not.equal(key('handle-2'));
  });

  it('falls back to the MCP session id, then to the token, when nothing is echoed', () => {
    expect(sessionHandle('mcp-1', 'tok')).to.equal('mcp-1');
    expect(sessionHandle(undefined, 'tok')).to.match(/^stdio:/);
  });

  it('reuses the live browser across an MCP session change when the handle is echoed', async () => {
    const server = await makeAcceptingServer();
    try {
      const first = await getOrCreateSession('mcp-1', server.url, 'tok');
      // The handle is minted per task, not derived from the MCP session id —
      // that id is shared by every concurrent task in the conversation.
      expect(first.handle).to.not.equal('mcp-1');

      // The client re-initialized: new MCP session id, same conversation.
      const churned = await getOrCreateSession(
        'mcp-2',
        server.url,
        'tok',
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        undefined,
        first.handle,
      );
      expect(churned.ws).to.equal(first.ws);

      // Same churned session id, but the handle was dropped — a new browser.
      const dropped = await getOrCreateSession('mcp-2', server.url, 'tok');
      expect(dropped.ws).to.not.equal(first.ws);
    } finally {
      await server.close();
    }
  });

  it('resolves only the exact open handle/token/API tuple without reconnecting', async () => {
    const server = await makeAcceptingServer();
    try {
      const active = await getOrCreateSession('mcp-1', server.url, 'tok');
      expect(
        getActiveSessionByHandle(active.handle, server.url, 'tok'),
      ).to.equal(active);
      expect(() =>
        getActiveSessionByHandle(active.handle, server.url, 'wrong-token'),
      ).to.throw(/unavailable/);
      expect(() =>
        getActiveSessionByHandle(active.handle, 'https://other.example', 'tok'),
      ).to.throw(/unavailable/);

      active.ws.close();
      await new Promise((resolve) => active.ws.once('close', resolve));
      expect(() =>
        getActiveSessionByHandle(active.handle, server.url, 'tok'),
      ).to.throw(/unavailable/);
    } finally {
      await server.close();
    }
  });
});

describe('agent-client integration binding key', () => {
  const key = (integrationId?: string, allowedDomains?: string[]) =>
    getSessionKey(
      'mcp-1',
      'tok',
      undefined,
      undefined,
      undefined,
      undefined,
      'handle-1',
      integrationId,
      allowedDomains,
    );

  it('separates the same integration under different domain scopes', () => {
    expect(key('op_int_a', ['https://a.com'])).to.not.equal(
      key('op_int_a', ['https://b.com']),
    );
  });

  it('separates a scoped binding from an unscoped one', () => {
    expect(key('op_int_a', ['https://a.com'])).to.not.equal(key('op_int_a'));
  });

  it('separates domain scopes containing delimiter characters', () => {
    expect(key('op_int_a', ['a,b', 'c'])).to.not.equal(
      key('op_int_a', ['a', 'b,c']),
    );
    expect(key('op_int_a|b')).to.not.equal(key('op_int_a', ['b']));
  });

  it('treats domain order as the same scope', () => {
    expect(key('op_int_a', ['https://a.com', 'https://b.com'])).to.equal(
      key('op_int_a', ['https://b.com', 'https://a.com']),
    );
  });

  it('ignores allowedDomains with no integrationId (it never reaches the wire)', () => {
    expect(key(undefined, ['https://a.com'])).to.equal(key(undefined));
  });

  it('preserves the exported legacy NUL-joined key format', () => {
    expect(
      getSessionKey(
        'mcp-1',
        'tok',
        undefined,
        undefined,
        undefined,
        undefined,
        'handle-1',
        'op_int_a',
        ['https://a.com'],
        'user-a',
      ),
    ).to.equal(
      `t:${hashToken('tok')}\u0000conv#handle-1\u0000int#${hashToken(JSON.stringify(['op_int_a', ['https://a.com']]))}\u0000user#${hashToken('user-a')}`,
    );
  });
});

describe('agent-client library resume scope', () => {
  for (const concurrent of [false, true]) {
    it(`rejects a forged handle during ${concurrent ? 'pending' : 'cached'} reuse without dispatching on the bound socket`, async () => {
      const server = await makeRespondingServer(() => ({ scoped: true }));
      const handle = `scope-${concurrent}`;
      const open = (echo: string, integration?: string, domains?: string[]) =>
        getOrCreateSession(
          'scope',
          server.url,
          'scope-token',
          undefined,
          undefined,
          undefined,
          undefined,
          false,
          undefined,
          echo,
          integration,
          domains,
        );
      const creation = open(handle, 'integration-a', ['https://a.com']);
      try {
        if (!concurrent) await creation;
        const forged =
          handle +
          '\u0000int#' +
          hashToken(JSON.stringify(['integration-a', ['https://a.com']]));
        const result = await open(forged).catch((error: unknown) => error);
        expect(result).to.be.instanceOf(Error);
        const bound = await creation;
        expect(await open(handle, 'integration-a', ['https://a.com'])).to.equal(
          bound,
        );
        expect(server.hits()).to.equal(1);
        expect((await send(bound, 'getCookies')).result).to.deep.equal({
          scoped: true,
        });
      } finally {
        await creation;
        await closeSessionByHandle(handle, 'scope-token');
        await server.close();
      }
    });
  }

  it('rejects unsafe handles at the public library boundary', async () => {
    const server = await makeRespondingServer(() => ({}));
    try {
      for (const handle of [
        's:\u0000bad',
        's:\tbad',
        's:\u202ebad',
        's:\u2028bad',
      ]) {
        const result = await getOrCreateSession(
          'invalid',
          server.url,
          'invalid-token',
          undefined,
          undefined,
          undefined,
          undefined,
          false,
          undefined,
          handle,
        ).catch((error: unknown) => error);
        expect(result).to.be.instanceOf(Error);
      }
      expect(server.hits()).to.equal(0);
    } finally {
      await server.close();
    }
  });

  it('treats blank echoes as new tasks and normalizes handles across library operations', async () => {
    const server = await makeRespondingServer(() => ({}));
    const open = (echo: string) =>
      getOrCreateSession(
        'normalization',
        server.url,
        'normalization-token',
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        undefined,
        echo,
      );
    try {
      const blank = await open('');
      const whitespace = await open('   ');
      expect(blank.handle).to.match(/^s:/);
      expect(whitespace.handle).to.match(/^s:/);
      expect(blank).not.to.equal(whitespace);
      const session = await open('  s:normalized  ');
      expect(session.handle).to.equal('s:normalized');
      expect(await open('s:normalized')).to.equal(session);
      expect(
        getActiveSessionByHandle(
          ' s:normalized ',
          server.url,
          'normalization-token',
        ),
      ).to.equal(session);
      await closeSession(
        'normalization',
        'normalization-token',
        undefined,
        undefined,
        undefined,
        undefined,
        ' s:normalized ',
      );
      expect(() =>
        getActiveSessionByHandle(
          session.handle,
          server.url,
          'normalization-token',
        ),
      ).to.throw(/unavailable/);
      const destroyed = await open(' s:destroy ');
      destroySession(
        'normalization',
        'normalization-token',
        undefined,
        undefined,
        undefined,
        undefined,
        ' s:destroy ',
      );
      expect(() =>
        getActiveSessionByHandle(
          destroyed.handle,
          server.url,
          'normalization-token',
        ),
      ).to.throw(/unavailable/);
      const closed = await open(' s:close-handle ');
      expect(
        await closeSessionByHandle(' s:close-handle ', 'normalization-token'),
      ).to.equal(true);
      expect(() =>
        getActiveSessionByHandle(
          closed.handle,
          server.url,
          'normalization-token',
        ),
      ).to.throw(/unavailable/);
      for (const invalid of ['s:\u0000bad', 's:\u202ebad', 's:\u2028bad']) {
        expect(() =>
          closeSession(
            undefined,
            'normalization-token',
            undefined,
            undefined,
            undefined,
            undefined,
            invalid,
          ),
        ).to.throw(PersonaConflictError);
        expect(() =>
          destroySession(
            undefined,
            'normalization-token',
            undefined,
            undefined,
            undefined,
            undefined,
            invalid,
          ),
        ).to.throw(PersonaConflictError);
        expect(() =>
          getActiveSessionByHandle(invalid, server.url, 'normalization-token'),
        ).to.throw(PersonaConflictError);
        expect(() =>
          closeSessionByHandle(invalid, 'normalization-token'),
        ).to.throw(PersonaConflictError);
      }
    } finally {
      await server.close();
    }
  });

  for (const concurrent of [false, true]) {
    it(`refuses changed integration scope for an owned handle during ${concurrent ? 'pending' : 'cached'} resume`, async () => {
      const server = await makeRespondingServer(() => ({ ok: true }));
      const open = (integration?: string, domains?: string[]) =>
        getOrCreateSession(
          'owned',
          server.url,
          'owned-token',
          undefined,
          undefined,
          undefined,
          undefined,
          false,
          undefined,
          's:owned',
          integration,
          domains,
        );
      try {
        const creation = open('integration-a', ['https://a.com']);
        if (!concurrent) await creation;
        const attempts = [
          open(),
          open('integration-b', ['https://a.com']),
          open('integration-a', ['https://b.com']),
        ].map((attempt) => attempt.catch((error: unknown) => error));
        const bound = await creation;
        for (const result of await Promise.all(attempts))
          expect(result).to.be.instanceOf(PersonaConflictError);
        expect(server.hits()).to.equal(1);
        expect(
          getActiveSessionByHandle('s:owned', server.url, 'owned-token'),
        ).to.equal(bound);
        expect((await send(bound, 'getCookies')).result).to.deep.equal({
          ok: true,
        });
        expect(await closeSessionByHandle('s:owned', 'owned-token')).to.equal(
          true,
        );
        const unboundCreation = open();
        if (!concurrent) await unboundCreation;
        const changed = await open('integration-a', ['https://a.com']).catch(
          (error: unknown) => error,
        );
        expect(changed).to.be.instanceOf(PersonaConflictError);
        const unbound = await unboundCreation;
        expect(server.hits()).to.equal(2);
        expect(
          getActiveSessionByHandle('s:owned', server.url, 'owned-token'),
        ).to.equal(unbound);
        expect(await closeSessionByHandle('s:owned', 'owned-token')).to.equal(
          true,
        );
      } finally {
        await server.close();
      }
    });
  }

  it('shares equivalent pending and cached scope while snapshotting caller domains', async () => {
    const server = await makeRespondingServer(() => ({}));
    const open = (integration?: string, domains?: string[]) =>
      getOrCreateSession(
        'legit',
        server.url,
        'legit-token',
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        undefined,
        'legit-handle',
        integration,
        domains,
      );
    try {
      const domains = ['https://b.com', 'https://a.com'];
      const first = open('integration-a', domains);
      const pendingReuse = open('integration-a', [...domains].reverse());
      domains.push('https://mutated.com');
      const bound = await first;
      expect(bound.allowedDomains).to.deep.equal([
        'https://b.com',
        'https://a.com',
      ]);
      expect(
        JSON.parse(
          new URL(server.upgradeUrls()[0], server.url).searchParams.get(
            'allowedDomains',
          )!,
        ),
      ).to.deep.equal(['https://b.com', 'https://a.com']);
      expect(await pendingReuse).to.equal(bound);
      expect(
        await open('integration-a', ['https://a.com', 'https://b.com']),
      ).to.equal(bound);
      expect(server.hits()).to.equal(1);
    } finally {
      await closeSessionByHandle('legit-handle', 'legit-token');
      await server.close();
    }
  });
});

describe('agent-client session diagnostics', () => {
  let server: Awaited<ReturnType<typeof makeRespondingServer>>;
  const handles: string[] = [];
  beforeEach(async () => {
    server = await makeRespondingServer(() => ({}));
  });
  const open = (handle: string, url = server.url) => {
    handles.push(handle);
    return getOrCreateSession(
      'eviction-diagnostic',
      url,
      'tok',
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      undefined,
      handle,
      'eviction-scope',
    );
  };
  afterEach(async () => {
    for (const handle of handles.splice(0)) {
      await closeSession(
        'eviction-diagnostic',
        'tok',
        undefined,
        undefined,
        undefined,
        undefined,
        handle,
        'eviction-scope',
      );
    }
    await server.close();
    sinon.restore();
  });

  for (const handle of [
    's:"\\quoted',
    's:eviction-long"\\' + 'x'.repeat(1024),
  ]) {
    it(`bounds and escapes the eviction key for a ${handle.length > 80 ? 'long' : 'short'} handle`, async () => {
      const stderr = sinon.spy(process.stderr, 'write');
      const neighbor = await open('s:diagnostic-neighbor');
      const session = await open(handle);
      expect(getActiveSessionByHandle(handle, server.url, 'tok')).to.equal(
        session,
      );
      const closed = once(session.ws, 'close');
      session.lastUsedAt = Date.now() - 16 * 60 * 1000;
      sweepSessions();
      await closed;
      const key = getSessionKey(
        'eviction-diagnostic',
        'tok',
        undefined,
        undefined,
        undefined,
        undefined,
        handle,
        'eviction-scope',
      );
      const previewKey = key.replace(
        `conv#${handle}`,
        `conv#${handle.slice(0, 80)}${handle.length > 80 ? '…' : ''}`,
      );
      const expected = `[agent-client] evicted session key=${JSON.stringify(previewKey)} reason=idle\n`;
      const line = stderr
        .getCalls()
        .map((call) => String(call.args[0]))
        .find((value) => value === expected);
      expect(line).to.be.a('string');
      expect(line).to.include('int#');
      expect(line!.slice(0, -1)).not.to.match(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
      expect(() =>
        getActiveSessionByHandle(handle, server.url, 'tok'),
      ).to.throw('The requested browser session is unavailable.');
      expect(
        getActiveSessionByHandle(neighbor.handle, server.url, 'tok'),
      ).to.equal(neighbor);
    });
  }

  for (const attachId of [
    'browser-\t-$&-$`-id',
    'browser-\t-$&-' + 'x'.repeat(1024),
  ]) {
    it(`bounds the logged attach# value for a ${attachId.length > 80 ? 'long' : 'short'} attach ID without changing session scope`, async () => {
      const handle = `attach:${attachId}`;
      const stderr = sinon.spy(process.stderr, 'write');
      try {
        const session = await getOrCreateSession(
          'attach-diagnostic',
          server.url,
          'tok',
          undefined,
          undefined,
          undefined,
          attachId,
          false,
          undefined,
          undefined,
          'attach-scope',
        );
        expect(
          new URL(server.upgradeUrls()[0], server.url).searchParams.get(
            'sessionId',
          ),
        ).to.equal(attachId);
        const key = getSessionKey(
          'attach-diagnostic',
          'tok',
          undefined,
          undefined,
          undefined,
          attachId,
          undefined,
          'attach-scope',
        );
        const closed = once(session.ws, 'close');
        session.lastUsedAt = Date.now() - 16 * 60 * 1000;
        sweepSessions();
        await closed;
        const expectedKey = key
          .replace(
            `conv#${handle}`,
            () => `conv#${handle.slice(0, 80)}${handle.length > 80 ? '…' : ''}`,
          )
          .replace(
            `attach#${attachId}`,
            () =>
              `attach#${attachId.slice(0, 80)}${attachId.length > 80 ? '…' : ''}`,
          );
        const expected = `[agent-client] evicted session key=${JSON.stringify(expectedKey)} reason=idle\n`;
        const lines = stderr.getCalls().map((call) => String(call.args[0]));
        expect(lines).to.include(expected);
        expect(expectedKey).to.include('\u0000int#');
      } finally {
        await closeSession(
          'attach-diagnostic',
          'tok',
          undefined,
          undefined,
          undefined,
          attachId,
          undefined,
          'attach-scope',
        );
      }
    });
  }

  it('escapes peer-controlled WebSocket close reasons in stderr', async () => {
    // Use a separate peer to send a real WebSocket close frame.
    const peer = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await once(peer, 'listening');
    const address = peer.address();
    assert(address && typeof address !== 'string');
    const reason = 'peer:\n\r\u001b\u202e\u200b"\\end';
    const stderr = sinon.spy(process.stderr, 'write');
    try {
      const session = await open(
        's:close-reason',
        `http://127.0.0.1:${address.port}`,
      );
      const closed = once(session.ws, 'close');
      for (const ws of peer.clients) ws.close(1008, reason);
      await closed;
      const line = stderr
        .getCalls()
        .map((call) => String(call.args[0]))
        .find((value) =>
          value.startsWith('[agent-client] WebSocket closed unexpectedly:'),
        );
      expect(line).to.be.a('string');
      expect(line!.slice(0, -1)).not.to.match(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
      expect(JSON.parse(line!.slice(line!.indexOf('reason=') + 7))).to.equal(
        reason,
      );
    } finally {
      for (const ws of peer.clients) ws.terminate();
      await new Promise<void>((resolve) => peer.close(() => resolve()));
    }
  });

  it('escapes the complete peer reason in a connect-close error', async () => {
    const reason = 'a'.repeat(100) + '\n\u202e"\\end';
    expect(Buffer.byteLength(reason)).to.be.at.most(123);
    const emit = WebSocket.prototype.emit;
    // Exercise the pre-open close path, which cannot be sent as a normal
    // post-upgrade close frame without first resolving the connection.
    sinon.stub(WebSocket.prototype, 'emit').callsFake(function (
      this: WebSocket,
      event,
      ...args
    ) {
      if (
        event === 'open' &&
        this.url?.startsWith(server.url.replace('http:', 'ws:'))
      ) {
        return emit.call(this, 'close', 1008, Buffer.from(reason));
      }
      return emit.call(this, event, ...args);
    });
    let error: unknown;
    try {
      await open('s:connect-close');
    } catch (caught) {
      error = caught;
    }
    expect(error).to.be.instanceOf(Error);
    const message = (error as Error).message;
    expect(message).not.to.match(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
    expect(JSON.parse(message.slice(message.indexOf('reason=') + 7))).to.equal(
      reason,
    );
  });
});

describe('agent-client mcp-session churn', () => {
  const bare = (sid: string, url: string) =>
    getOrCreateSession(sid, url, 'tok');

  // "Orphan adoption" let a bare call recover a browser whose MCP session went
  // quiet — the same guess that collided tasks. The handle is now the only way back.
  it("does not hand a quiet session's browser to the next bare caller", async () => {
    const server = await makeAcceptingServer();
    try {
      const first = await bare('mcp-a', server.url);
      dropMcpSession('mcp-a');

      const next = await bare('mcp-b', server.url);
      expect(next.ws).to.not.equal(first.ws);

      // The original browser is still reachable — by its handle.
      const resumed = await getOrCreateSession(
        'mcp-b',
        server.url,
        'tok',
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        undefined,
        first.handle,
      );
      expect(resumed.ws).to.equal(first.ws);
    } finally {
      await server.close();
    }
  });

  it("never lets a bare caller reach another conversation's live browser", async () => {
    const server = await makeAcceptingServer();
    try {
      const live = await bare('mcp-live', server.url);
      const other = await bare('mcp-new', server.url);
      expect(other.ws).to.not.equal(live.ws);
    } finally {
      await server.close();
    }
  });
});

describe('agent-client createProfile with os and humanlike', () => {
  let fetchStub: sinon.SinonStub;

  afterEach(() => {
    sinon.restore();
  });

  for (const recovery of ['reconnect', 'recreate'] as const) {
    it(`preserves profile OS on ${recovery} after socket loss`, async () => {
      const server = await makeRespondingServer(() => ({ ok: true }));
      fetchStub = sinon.stub(globalThis, 'fetch').callsFake(
        async () =>
          new Response(
            JSON.stringify({ id: `profile-${fetchStub.callCount}` }),
            {
              status: 200,
            },
          ),
      );
      const open = (os?: string) =>
        getOrCreateSession(
          `profile-${recovery}`,
          server.url,
          'tok',
          undefined,
          undefined,
          { name: 'recovery-profile' },
          undefined,
          false,
          undefined,
          `profile-${recovery}-handle`,
          undefined,
          undefined,
          os,
        );

      try {
        const first = await open('macos');
        const closed = new Promise<void>((resolve) =>
          first.ws.once('close', () => resolve()),
        );
        first.ws.terminate();
        await closed;

        const session = recovery === 'reconnect' ? first : await open();
        const response = await send(session, 'getCookies');
        expect(response.result).to.deep.equal({ ok: true });
        expect(fetchStub.callCount).to.equal(recovery === 'reconnect' ? 1 : 2);
        for (const call of fetchStub.getCalls()) {
          expect(
            new URL(call.args[0]).searchParams.get('emulationOs'),
          ).to.equal('macos');
        }
        const attach = new URL(server.upgradeUrls()[1]!, server.url);
        expect(attach.searchParams.get('sessionId')).to.equal(
          recovery === 'reconnect' ? 'profile-1' : 'profile-2',
        );
        expect(attach.searchParams.has('emulationOs')).to.equal(false);
        expect(session.persona?.emulationOs).to.equal('macos');
      } finally {
        await server.close();
      }
    });
  }

  it('forwards OS to profile creation and humanlike to the Agent attach', async () => {
    const server = await makeAcceptingServer();
    try {
      fetchStub = sinon.stub(globalThis, 'fetch').resolves(
        new Response(JSON.stringify({ id: 'sess-test-123' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      await getOrCreateSession(
        'mcp-create-profile',
        server.url,
        'tok',
        undefined, // proxy
        undefined, // profile (string)
        { name: 'my-profile' }, // createProfile
        undefined, // attachSessionId
        false, // compliant
        undefined, // source
        undefined, // echoedSessionId
        undefined, // integrationId
        undefined, // allowedDomains
        'macos', // os
        true, // humanlike
      );

      expect(fetchStub.calledOnce).to.be.true;
      const calledUrl = new URL(fetchStub.firstCall.args[0] as string);
      expect(calledUrl.pathname).to.equal('/profile');
      expect(calledUrl.searchParams.get('emulationOs')).to.equal('macos');
      expect(calledUrl.searchParams.has('humanlike')).to.equal(false);
      const headers = new Headers(fetchStub.firstCall.args[1]?.headers);
      expect(headers.get('x-browserless-mcp-tool')).to.equal(
        'browserless_agent',
      );
      expect(headers.get('content-type')).to.equal('application/json');
      const attachUrl = new URL(server.upgradeUrls()[0]!, server.url);
      expect(attachUrl.searchParams.get('sessionId')).to.equal('sess-test-123');
      expect(attachUrl.searchParams.get('humanlike')).to.equal('true');
    } finally {
      await server.close();
    }
  });

  it('omits emulationOs and humanlike from POST /profile when not provided', async () => {
    const server = await makeAcceptingServer();
    try {
      fetchStub = sinon.stub(globalThis, 'fetch').resolves(
        new Response(JSON.stringify({ id: 'sess-no-os' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      await getOrCreateSession(
        'mcp-create-profile-bare',
        server.url,
        'tok',
        undefined, // proxy
        undefined, // profile (string)
        { name: 'bare-profile' }, // createProfile
      );

      expect(fetchStub.calledOnce).to.be.true;
      const calledUrl = new URL(fetchStub.firstCall.args[0] as string);
      expect(calledUrl.searchParams.has('emulationOs')).to.be.false;
      expect(calledUrl.searchParams.has('humanlike')).to.be.false;
    } finally {
      await server.close();
    }
  });

  it('forwards emulationOs through profile creation like the shipped os alias', async () => {
    const fetchStub = sinon.stub(globalThis, 'fetch').resolves(
      new Response(JSON.stringify({ id: 'created-profile' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const server = await makeAcceptingServer();
    try {
      await getOrCreateSession(
        'mcp-create-profile-emulation-os',
        server.url,
        'tok',
        undefined,
        undefined,
        { name: 'emulated-profile' },
        undefined,
        false,
        undefined,
        'emulated-profile-handle',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { emulationOs: 'macos' },
      );

      const calledUrl = new URL(fetchStub.firstCall.args[0] as string);
      expect(calledUrl.searchParams.get('emulationOs')).to.equal('macos');
    } finally {
      fetchStub.restore();
      await server.close();
    }
  });

  it('forwards humanlike=false explicitly on the Agent attach', async () => {
    const server = await makeAcceptingServer();
    try {
      fetchStub = sinon.stub(globalThis, 'fetch').resolves(
        new Response(JSON.stringify({ id: 'sess-hl-false' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      await getOrCreateSession(
        'mcp-create-profile-hl-false',
        server.url,
        'tok',
        undefined, // proxy
        undefined, // profile (string)
        { name: 'hl-false-profile' }, // createProfile
        undefined, // attachSessionId
        false, // compliant
        undefined, // source
        undefined, // echoedSessionId
        undefined, // integrationId
        undefined, // allowedDomains
        undefined, // os
        false, // humanlike — explicitly disabled
      );

      expect(fetchStub.calledOnce).to.be.true;
      const calledUrl = new URL(fetchStub.firstCall.args[0] as string);
      expect(calledUrl.searchParams.has('humanlike')).to.equal(false);
      const attachUrl = new URL(server.upgradeUrls()[0]!, server.url);
      expect(attachUrl.searchParams.get('sessionId')).to.equal('sess-hl-false');
      expect(attachUrl.searchParams.get('humanlike')).to.equal('false');
    } finally {
      await server.close();
    }
  });
});

describe('agent-client reconnection lifecycle', () => {
  afterEach(() => sinon.restore());

  const closeHandled = (mcpSessionId: string, token: string, handle: string) =>
    closeSession(
      mcpSessionId,
      token,
      undefined,
      undefined,
      undefined,
      undefined,
      handle,
    );

  const createGatedReconnectServer = async (holdUpgrades: number[] = [2]) => {
    const wss = new WebSocketServer({ noServer: true });
    const httpServer = http.createServer();
    let upgrades = 0;
    const gates = new Map<
      number,
      {
        reached: Promise<void>;
        resolveReached: () => void;
        gate: Promise<void>;
        release: () => void;
        closed: Promise<void>;
        resolveClosed: () => void;
      }
    >();
    for (const num of holdUpgrades) {
      let resolveReached!: () => void;
      const reached = new Promise<void>((resolve) => {
        resolveReached = resolve;
      });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let resolveClosed!: () => void;
      const closed = new Promise<void>((resolve) => {
        resolveClosed = resolve;
      });
      gates.set(num, {
        reached,
        resolveReached,
        gate,
        release,
        closed,
        resolveClosed,
      });
    }

    httpServer.on('upgrade', (req, socket, head) => {
      upgrades++;
      const upgradeNum = upgrades;
      socket.on('error', () => {});
      const gated = gates.get(upgradeNum);
      const completeUpgrade = () => {
        wss.handleUpgrade(req, socket, head, (ws) => {
          if (gated) ws.on('close', () => gated.resolveClosed());
          ws.on('message', (data: Buffer) => {
            const msg = JSON.parse(data.toString('utf8')) as {
              id: number;
              method: string;
            };
            ws.send(
              JSON.stringify({
                id: msg.id,
                result: { ok: true, method: msg.method, upgradeNum },
              }),
            );
          });
        });
      };

      if (gated) {
        gated.resolveReached();
        void gated.gate.then(completeUpgrade);
      } else {
        completeUpgrade();
      }
    });

    await new Promise<void>((resolve) =>
      httpServer.listen(0, '127.0.0.1', () => resolve()),
    );
    const port = (httpServer.address() as { port: number }).port;
    return {
      url: `http://127.0.0.1:${port}`,
      upgrades: () => upgrades,
      gate: (num: number) => gates.get(num)!,
      close: async () => {
        for (const g of gates.values()) g.release();
        wss.clients.forEach((c) => c.terminate());
        httpServer.closeAllConnections?.();
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      },
    };
  };

  it('A (incl. B): keeps the active session registered after reconnection for reuse and handle lookup', async () => {
    const server = await makeRespondingServer(() => ({ ok: true }));
    const token = 'reconn-reg-token';
    const beforeCount = activeAgentSessionCount();
    let handle: string | undefined;
    try {
      const session = await getOrCreateSession('reconn-reg', server.url, token);
      handle = session.handle;
      expect(activeAgentSessionCount()).to.equal(beforeCount + 1);

      const closed = once(session.ws, 'close');
      session.ws.terminate();
      await closed;

      const res = await send(session, 'getCookies');
      expect(res.result).to.deep.equal({ ok: true });
      expect(session.ws.readyState).to.equal(WebSocket.OPEN);
      expect(server.hits()).to.equal(2);
      expect(activeAgentSessionCount()).to.equal(beforeCount + 1);
      expect(
        getActiveSessionByHandle(session.handle, server.url, token),
      ).to.equal(session);

      const onSession = sinon.spy();
      const reused = await getOrCreateSession(
        'reconn-reg',
        server.url,
        token,
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        undefined,
        session.handle,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        onSession,
      );
      expect(reused).to.equal(session);
      expect(onSession.calledOnce).to.equal(true);
      expect(onSession.firstCall.args[0]).to.equal(true);
      expect(server.hits()).to.equal(2);
    } finally {
      if (handle) await closeHandled('reconn-reg', token, handle);
      await server.close();
    }
  });

  it('D: allows sweepSessions() to idle-evict and proper-close a reconnected session', async () => {
    const server = await makeRespondingServer(() => ({}));
    const token = 'reconn-sweep-token';
    let handle: string | undefined;
    try {
      const session = await getOrCreateSession(
        'reconn-sweep',
        server.url,
        token,
      );
      handle = session.handle;

      const firstClosed = once(session.ws, 'close');
      session.ws.terminate();
      await firstClosed;

      await send(session, 'getCookies');
      const outbound = sinon.spy(session.ws, 'send');
      const sweptBefore = sweptSessionTotal();
      session.lastUsedAt = Date.now() - 16 * 60 * 1000;

      const sweptClosed = once(session.ws, 'close');
      sweepSessions();
      await sweptClosed;

      expect(outbound.calledOnce).to.equal(true);
      expect(JSON.parse(String(outbound.firstCall.args[0]))).to.include({
        method: 'close',
      });
      expect(sweptSessionTotal()).to.equal(sweptBefore + 1);
      expect(() =>
        getActiveSessionByHandle(handle!, server.url, token),
      ).to.throw('unavailable');
    } finally {
      if (handle) {
        destroySession(
          'reconn-sweep',
          token,
          undefined,
          undefined,
          undefined,
          undefined,
          handle,
        );
      }
      await server.close();
    }
  });

  it('E (incl. C): repeated reconnects do not duplicate entries or leak sockets, and closeSession() cleans up cleanly', async () => {
    const server = await makeRespondingServer(() => ({ ok: true }));
    const token = 'reconn-repeat-token';
    const beforeCount = activeAgentSessionCount();
    let handle: string | undefined;
    try {
      const session = await getOrCreateSession(
        'reconn-repeat',
        server.url,
        token,
      );
      handle = session.handle;
      const ws1 = session.ws;

      const closed1 = once(ws1, 'close');
      ws1.terminate();
      await closed1;
      await send(session, 'getCookies');
      const ws2 = session.ws;
      expect(ws2).to.not.equal(ws1);

      const closed2 = once(ws2, 'close');
      ws2.terminate();
      await closed2;
      await send(session, 'getCookies');
      const ws3 = session.ws;
      expect(ws3).to.not.equal(ws2);

      expect(ws1.readyState).to.equal(WebSocket.CLOSED);
      expect(ws2.readyState).to.equal(WebSocket.CLOSED);
      expect(ws3.readyState).to.equal(WebSocket.OPEN);
      expect(server.hits()).to.equal(3);
      expect(activeAgentSessionCount()).to.equal(beforeCount + 1);
      expect(getActiveSessionByHandle(handle, server.url, token)).to.equal(
        session,
      );

      const closed3 = once(ws3, 'close');
      await closeHandled('reconn-repeat', token, handle);
      await closed3;
      expect(ws3.readyState).to.equal(WebSocket.CLOSED);
      expect(activeAgentSessionCount()).to.equal(beforeCount);
      expect(() =>
        getActiveSessionByHandle(handle!, server.url, token),
      ).to.throw('unavailable');
    } finally {
      if (handle) await closeHandled('reconn-repeat', token, handle);
      await server.close();
    }
  });

  it('F: a delayed close event from an old WebSocket cannot delete a newer valid connection', async () => {
    const wss = new WebSocketServer({ noServer: true });
    const httpServer = http.createServer();
    let upgrades = 0;
    let socket1: import('node:stream').Duplex | undefined;
    httpServer.on('upgrade', (req, socket, head) => {
      upgrades++;
      socket.on('error', () => {});
      if (upgrades === 1) socket1 = socket;
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('message', (data: Buffer) => {
          const msg = JSON.parse(data.toString('utf8')) as { id: number };
          ws.send(
            JSON.stringify({ id: msg.id, result: { ok: true, upgrades } }),
          );
        });
      });
    });
    await new Promise<void>((resolve) =>
      httpServer.listen(0, '127.0.0.1', () => resolve()),
    );
    const port = (httpServer.address() as { port: number }).port;
    const url = `http://127.0.0.1:${port}`;
    const token = 'reconn-delayed-close-token';
    const beforeCount = activeAgentSessionCount();
    let handle: string | undefined;

    try {
      const session = await getOrCreateSession('reconn-delayed', url, token);
      handle = session.handle;
      const oldWs = session.ws;

      // Pause the server-side socket for ws1 before oldWs.close(), holding
      // ws1 in WebSocket.CLOSING until after send() connects ws2 and registers it.
      socket1!.pause();
      let oldClosedFired = false;
      const oldClosed = once(oldWs, 'close').then(() => {
        oldClosedFired = true;
      });
      oldWs.close();
      expect(oldWs.readyState).to.equal(WebSocket.CLOSING);

      const response = await send(session, 'getCookies');
      expect(response.result).to.deep.equal({ ok: true, upgrades: 2 });
      expect(oldClosedFired).to.equal(false);
      expect(session.ws).to.not.equal(oldWs);
      expect(session.ws.readyState).to.equal(WebSocket.OPEN);
      expect(activeAgentSessionCount()).to.equal(beforeCount + 1);
      expect(getActiveSessionByHandle(handle, url, token)).to.equal(session);

      socket1!.resume();
      await oldClosed;
      expect(oldClosedFired).to.equal(true);
      expect(activeAgentSessionCount()).to.equal(beforeCount + 1);
      expect(getActiveSessionByHandle(handle, url, token)).to.equal(session);

      const next = await send(session, 'getCookies');
      expect(next.result).to.deep.equal({ ok: true, upgrades: 2 });
      expect(upgrades).to.equal(2);
    } finally {
      socket1?.resume();
      if (handle) await closeHandled('reconn-delayed', token, handle);
      wss.clients.forEach((c) => c.terminate());
      httpServer.closeAllConnections?.();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });

  it('G: refuses to overwrite a concurrent getOrCreateSession() that supersedes an in-flight reconnect and closes the orphan socket', async () => {
    const server = await createGatedReconnectServer([2]);
    const token = 'reconn-superseded-token';
    const beforeCount = activeAgentSessionCount();
    let handle: string | undefined;

    try {
      const session = await getOrCreateSession(
        'reconn-superseded',
        server.url,
        token,
      );
      handle = session.handle;

      const firstClosed = once(session.ws, 'close');
      session.ws.terminate();
      await firstClosed;

      const sendPromise = send(session, 'getCookies');
      await server.gate(2).reached;

      const newerSession = await getOrCreateSession(
        'reconn-superseded',
        server.url,
        token,
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        undefined,
        handle,
      );
      expect(newerSession).to.not.equal(session);

      server.gate(2).release();

      let sendErr: unknown;
      try {
        await sendPromise;
      } catch (err) {
        sendErr = err;
      }
      expect(sendErr).to.be.an('error');
      expect((sendErr as Error).message).to.match(/replaced|WebSocket closed/i);

      await server.gate(2).closed;
      expect(getActiveSessionByHandle(handle, server.url, token)).to.equal(
        newerSession,
      );
      expect(activeAgentSessionCount()).to.equal(beforeCount + 1);

      const okRes = await send(newerSession, 'getCookies');
      expect(okRes.result).to.deep.equal({
        ok: true,
        method: 'getCookies',
        upgradeNum: 3,
      });
      expect(server.upgrades()).to.equal(3);
    } finally {
      if (handle) await closeHandled('reconn-superseded', token, handle);
      expect(activeAgentSessionCount()).to.equal(beforeCount);
      await server.close();
    }
  });

  const runCloseDuringReconnect = async (
    mcpSessionId: string,
    token: string,
    invokeClose: (
      session: Awaited<ReturnType<typeof getOrCreateSession>>,
      handle: string,
    ) => unknown,
    afterClose?: (
      session: Awaited<ReturnType<typeof getOrCreateSession>>,
      handle: string,
      server: Awaited<ReturnType<typeof createGatedReconnectServer>>,
      beforeCount: number,
    ) => Promise<void>,
  ) => {
    const server = await createGatedReconnectServer([2]);
    const beforeCount = activeAgentSessionCount();
    let handle: string | undefined;

    try {
      const session = await getOrCreateSession(mcpSessionId, server.url, token);
      handle = session.handle;

      const firstClosed = once(session.ws, 'close');
      session.ws.terminate();
      await firstClosed;

      const sendPromise = send(session, 'getCookies');
      await server.gate(2).reached;

      await invokeClose(session, handle);
      server.gate(2).release();

      let err: unknown;
      try {
        await sendPromise;
      } catch (e) {
        err = e;
      }
      expect(err).to.be.an('error');
      expect((err as Error).message).to.match(/replaced|WebSocket closed/i);

      await server.gate(2).closed;
      expect(activeAgentSessionCount()).to.equal(beforeCount);
      expect(() =>
        getActiveSessionByHandle(handle!, server.url, token),
      ).to.throw('unavailable');

      if (afterClose) await afterClose(session, handle, server, beforeCount);
    } finally {
      if (handle) await closeHandled(mcpSessionId, token, handle);
      await server.close();
    }
  };

  it('H: closeSession() called while send() is awaiting reconnection disposes the replacement socket without re-registering', () =>
    runCloseDuringReconnect(
      'reconn-close-inflight',
      'reconn-close-inflight-token',
      (_session, handle) =>
        closeHandled(
          'reconn-close-inflight',
          'reconn-close-inflight-token',
          handle,
        ),
      async (session, handle, server, beforeCount) => {
        const fresh = await getOrCreateSession(
          'reconn-close-inflight',
          server.url,
          'reconn-close-inflight-token',
          undefined,
          undefined,
          undefined,
          undefined,
          false,
          undefined,
          handle,
        );
        expect(fresh).to.not.equal(session);
        expect(server.upgrades()).to.equal(3);
        expect(activeAgentSessionCount()).to.equal(beforeCount + 1);
      },
    ));

  it('I: closeSessionByHandle() called while send() is awaiting reconnection prevents re-registration and disposes the socket', () =>
    runCloseDuringReconnect(
      'reconn-close-handle-inflight',
      'reconn-close-handle-inflight-token',
      async (_session, handle) => {
        const closed = await closeSessionByHandle(
          handle,
          'reconn-close-handle-inflight-token',
        );
        expect(closed).to.equal(true);
      },
    ));

  it('J: destroySession() called while send() is awaiting reconnection disposes the replacement socket without re-registering', () =>
    runCloseDuringReconnect(
      'reconn-destroy-inflight',
      'reconn-destroy-inflight-token',
      (session, handle) =>
        destroySession(
          'reconn-destroy-inflight',
          'reconn-destroy-inflight-token',
          undefined,
          undefined,
          undefined,
          undefined,
          handle,
          undefined,
          undefined,
          undefined,
          session,
        ),
    ));

  it('K: send() rejects commands on a held session marked closed even while its WebSocket is still OPEN', async () => {
    let releaseClose!: () => void;
    let closeReached!: () => void;
    const closeRequestReceived = new Promise<void>((resolve) => {
      closeReached = resolve;
    });
    const receivedMethods: string[] = [];
    const server = await makeRespondingServer((method) => {
      receivedMethods.push(method);
      if (method === 'close') {
        closeReached();
        return new Promise<Record<string, never>>((resolve) => {
          releaseClose = () => resolve({});
        });
      }
      return { ok: true };
    });
    const token = 'closed-open-ws-token';
    let handle: string | undefined;

    try {
      const session = await getOrCreateSession(
        'closed-open-ws',
        server.url,
        token,
      );
      handle = session.handle;
      const ws = session.ws;

      session.lastUsedAt = Date.now() - 16 * 60 * 1000;
      sweepSessions();
      await closeRequestReceived;
      expect(ws.readyState).to.equal(WebSocket.OPEN);

      let err: unknown;
      try {
        await send(session, 'getCookies');
      } catch (e) {
        err = e;
      }
      expect(err).to.be.an('error');
      expect((err as Error).message).to.equal(
        'Agent WebSocket closed before sending "getCookies" command',
      );
      expect(receivedMethods).to.deep.equal(['close']);

      const wsClosed = once(ws, 'close');
      releaseClose();
      await wsClosed;
    } finally {
      releaseClose?.();
      if (handle) {
        destroySession(
          'closed-open-ws',
          token,
          undefined,
          undefined,
          undefined,
          undefined,
          handle,
        );
      }
      await server.close();
    }
  });

  it('L: repeated concurrent send() calls share a single reconnect and attach one close listener per socket', async () => {
    const server = await createGatedReconnectServer([2, 3]);
    const token = 'reconn-concurrent-send-token';
    const beforeCount = activeAgentSessionCount();
    let handle: string | undefined;

    try {
      const session = await getOrCreateSession(
        'reconn-concurrent-send',
        server.url,
        token,
      );
      handle = session.handle;
      let currentWs = session.ws;
      const expectedCloseListeners = currentWs.listenerCount('close');

      for (const upgradeNum of [2, 3]) {
        const closed = once(currentWs, 'close');
        currentWs.terminate();
        await closed;

        const p1 = send(session, 'getCookies');
        const p2 = send(session, 'snapshot');
        await server.gate(upgradeNum).reached;
        server.gate(upgradeNum).release();

        const [r1, r2] = await Promise.all([p1, p2]);
        expect(r1.result).to.deep.equal({
          ok: true,
          method: 'getCookies',
          upgradeNum,
        });
        expect(r2.result).to.deep.equal({
          ok: true,
          method: 'snapshot',
          upgradeNum,
        });
        expect(session.ws).to.not.equal(currentWs);
        expect(session.ws.listenerCount('close')).to.equal(
          expectedCloseListeners,
        );
        expect(server.upgrades()).to.equal(upgradeNum);
        expect(activeAgentSessionCount()).to.equal(beforeCount + 1);
        currentWs = session.ws;
      }

      const finalClosed = once(currentWs, 'close');
      await closeHandled('reconn-concurrent-send', token, handle);
      await finalClosed;
      expect(activeAgentSessionCount()).to.equal(beforeCount);
    } finally {
      if (handle) await closeHandled('reconn-concurrent-send', token, handle);
      await server.close();
    }
  });

  it('M: closeSession() scheduled in the reconnect-completion microtask turn still invalidates the session', async () => {
    const server = await createGatedReconnectServer([2]);
    const token = 'reconn-microtask-gap-token';
    const beforeCount = activeAgentSessionCount();
    let handle: string | undefined;
    let emitStub: sinon.SinonStub | undefined;

    try {
      const session = await getOrCreateSession(
        'reconn-microtask-gap',
        server.url,
        token,
      );
      handle = session.handle;

      const firstClosed = once(session.ws, 'close');
      session.ws.terminate();
      await firstClosed;

      const sendPromise = send(session, 'getCookies');
      await server.gate(2).reached;

      const origEmit = WebSocket.prototype.emit;
      let closeDone: Promise<void> | undefined;
      let resolveCloseScheduled!: () => void;
      const closeScheduled = new Promise<void>((resolve) => {
        resolveCloseScheduled = resolve;
      });
      // WebSocket shares EventEmitter.prototype.emit with ws server sockets;
      // filtering by `this.url` isolates the client WebSocket open event so
      // closeSession() runs in the same microtask turn right after handshake.
      emitStub = sinon.stub(WebSocket.prototype, 'emit').callsFake(function (
        this: WebSocket,
        event: string | symbol,
        ...args: unknown[]
      ) {
        if (
          event === 'open' &&
          typeof this.url === 'string' &&
          this.url.startsWith('ws')
        ) {
          emitStub!.restore();
          const result = origEmit.call(this, event, ...args);
          queueMicrotask(() => {
            closeDone = Promise.resolve(
              closeHandled('reconn-microtask-gap', token, handle!),
            );
            resolveCloseScheduled();
          });
          return result;
        }
        return origEmit.call(this, event, ...args);
      });

      server.gate(2).release();

      await closeScheduled;
      await closeDone;
      await sendPromise.catch(() => {});

      expect(activeAgentSessionCount()).to.equal(beforeCount);
      expect(() =>
        getActiveSessionByHandle(handle!, server.url, token),
      ).to.throw('unavailable');

      await server.gate(2).closed;

      let reuseErr: unknown;
      try {
        await send(session, 'getCookies');
      } catch (e) {
        reuseErr = e;
      }
      expect(reuseErr).to.be.an('error');
      expect((reuseErr as Error).message).to.match(/WebSocket closed/i);

      const fresh = await getOrCreateSession(
        'reconn-microtask-gap',
        server.url,
        token,
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        undefined,
        handle,
      );
      expect(fresh).to.not.equal(session);
      expect(server.upgrades()).to.equal(3);
      expect(activeAgentSessionCount()).to.equal(beforeCount + 1);
    } finally {
      emitStub?.restore();
      if (handle) await closeHandled('reconn-microtask-gap', token, handle);
      await server.close();
    }
  });

  it('N: rejects a replacement socket that transitions to CLOSING before send() resumes without registering or poisoning recovery', async () => {
    const wss = new WebSocketServer({ noServer: true });
    const httpServer = http.createServer();
    let upgrades = 0;

    httpServer.on('upgrade', (req, socket, head) => {
      upgrades++;
      const upgradeNum = upgrades;
      socket.on('error', () => {});

      if (upgradeNum === 2) {
        const key = String(req.headers['sec-websocket-key'] ?? '');
        const accept = createHash('sha1')
          .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
          .digest('base64');
        // Deliver HTTP 101 and a server Close frame (1000) in a single write
        // so ws transitions the client socket to CLOSING via nextTick before
        // connect()'s promise continuation executes.
        const hdr = Buffer.from(
          'HTTP/1.1 101 Switching Protocols\r\n' +
            'Upgrade: websocket\r\n' +
            'Connection: Upgrade\r\n' +
            `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
        );
        const closeFrame = Buffer.from([0x88, 0x02, 0x03, 0xe8]);
        socket.write(Buffer.concat([hdr, closeFrame]));
        socket.once('data', () => socket.end());
        return;
      }

      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('message', (data: Buffer) => {
          const msg = JSON.parse(data.toString('utf8')) as { id: number };
          ws.send(
            JSON.stringify({ id: msg.id, result: { ok: true, upgradeNum } }),
          );
        });
      });
    });

    await new Promise<void>((resolve) =>
      httpServer.listen(0, '127.0.0.1', () => resolve()),
    );
    const port = (httpServer.address() as { port: number }).port;
    const url = `http://127.0.0.1:${port}`;
    const token = 'reconn-closing-on-open-token';
    const beforeCount = activeAgentSessionCount();
    let handle: string | undefined;

    try {
      const session = await getOrCreateSession(
        'reconn-closing-on-open',
        url,
        token,
      );
      handle = session.handle;
      const ws1 = session.ws;

      const closed1 = once(ws1, 'close');
      ws1.terminate();
      await closed1;

      const onSession = sinon.spy();
      let err: unknown;
      try {
        await send(session, 'getCookies', {}, undefined, onSession);
      } catch (e) {
        err = e;
      }
      expect(err).to.be.an('error');
      expect((err as Error).message).to.equal(
        'Agent WebSocket closed before sending "getCookies" command',
      );
      expect(onSession.called).to.equal(false);
      expect(session.ws).to.equal(ws1);
      expect(session.msgId).to.equal(0);
      expect(activeAgentSessionCount()).to.equal(beforeCount);
      expect(() => getActiveSessionByHandle(handle!, url, token)).to.throw(
        'unavailable',
      );

      const recovered = await send(session, 'getCookies');
      expect(recovered.result).to.deep.equal({ ok: true, upgradeNum: 3 });
      expect(upgrades).to.equal(3);
      expect(activeAgentSessionCount()).to.equal(beforeCount + 1);
      expect(getActiveSessionByHandle(handle!, url, token)).to.equal(session);
    } finally {
      if (handle) await closeHandled('reconn-closing-on-open', token, handle);
      wss.clients.forEach((c) => c.terminate());
      httpServer.closeAllConnections?.();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });
});
