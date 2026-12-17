import { expect } from 'chai';
import sinon from 'sinon';
import {
  PerformanceAudits,
  PERFORMANCE_AUDIT_TTL_MS,
} from '../../src/lib/performance-audits.js';

const params = { url: 'https://example.com' };
const never = () => new Promise<never>(() => {});
const settle = () => new Promise((resolve) => setImmediate(resolve));

describe('server-started performance audits', () => {
  it('starts after returning and retains the result for its owner', async () => {
    const audits = new PerformanceAudits();
    const execute = sinon.stub().resolves({ content: [] });
    const ref = audits.start(params, 'alice', execute);
    expect(execute.callCount).to.equal(0);
    expect(audits.read(ref, 'alice')).to.equal(undefined);
    await settle();
    expect(execute.callCount).to.equal(1);
    expect(execute.firstCall.args[0]).to.deep.equal(params);
    expect(audits.read(ref, 'alice')).to.deep.equal({ content: [] });
    expect(() => audits.read(ref, 'bob')).to.throw('unavailable');
  });

  it('retains failures, including synchronous throws, without rejecting unhandled', async () => {
    const audits = new PerformanceAudits();
    const rejected = audits.start(params, 'alice', () =>
      Promise.reject(new Error('Audit backend unavailable')),
    );
    const thrown = audits.start(params, 'alice', () => {
      throw new Error('Synchronous failure');
    });
    await settle();
    expect(() => audits.read(rejected, 'alice')).to.throw(
      'Audit backend unavailable',
    );
    expect(() => audits.read(thrown, 'alice')).to.throw('Synchronous failure');
  });

  it('rejects oversized reports', async () => {
    const audits = new PerformanceAudits();
    const ref = audits.start(params, 'alice', async () => ({
      content: [{ type: 'text', text: 'x'.repeat(1024 * 1024) }],
    }));
    await settle();
    expect(() => audits.read(ref, 'alice')).to.throw('size limit');
  });

  it('evicts old completed results instead of blocking new audits', async () => {
    const audits = new PerformanceAudits();
    const first = audits.start(params, 'alice', async () => ({ content: [] }));
    await settle();
    for (let i = 1; i < 16; i++) audits.start(params, 'alice', never);
    expect(() => audits.start(params, 'alice', never)).not.to.throw();
    expect(() => audits.read(first, 'alice')).to.throw('unavailable');
  });

  it('bounds running audits and input, and aborts expired audits', async () => {
    const clock = sinon.useFakeTimers();
    try {
      const audits = new PerformanceAudits();
      let signal!: AbortSignal;
      const ref = audits.start(params, 'alice', (_params, s) => {
        signal = s;
        return never();
      });
      await clock.tickAsync(0);
      expect(() =>
        audits.start(
          { ...params, config: { value: 'x'.repeat(65536) } },
          'alice',
          never,
        ),
      ).to.throw('size limit');
      for (let i = 1; i < 16; i++) audits.start(params, 'alice', never);
      expect(() => audits.start(params, 'alice', never)).to.throw('Too many');
      await clock.tickAsync(PERFORMANCE_AUDIT_TTL_MS);
      expect(signal.aborted).to.equal(true);
      expect(() => audits.read(ref, 'alice')).to.throw('expired');
      expect(() => audits.start(params, 'alice', never)).not.to.throw();
    } finally {
      clock.restore();
    }
  });
});
