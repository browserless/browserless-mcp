import { expect } from 'chai';
import {
  endRunCall,
  resetRunsForTests,
  startRunCall,
} from '../../src/lib/analytics-run.js';

describe('analytics runs', () => {
  afterEach(resetRunsForTests);

  it('reuses a run until exactly 30 idle minutes', () => {
    const id = startRunCall('one', 0);
    expect(startRunCall('two', 0)).not.to.equal(id);
    expect(startRunCall('one', 1_799_000)).to.equal(id);
    expect(startRunCall('one', 3_599_000)).not.to.equal(id);
  });

  it('refreshes activity on completion without reviving superseded runs', () => {
    const long = startRunCall('long', 0);
    endRunCall('long', long, 45 * 60_000);
    expect(startRunCall('long', 50 * 60_000)).to.equal(long);

    const old = startRunCall('overlap', 0);
    const current = startRunCall('overlap', 31 * 60_000);
    expect(current).not.to.equal(old);
    endRunCall('overlap', old, 40 * 60_000);
    expect(startRunCall('overlap', 41 * 60_000)).to.equal(current);
  });

  it('evicts the least recently active caller', () => {
    const refreshed = startRunCall('refreshed', 0);
    const evicted = startRunCall('evicted', 1);
    for (let i = 0; i < 9_998; i++) startRunCall(String(i), i + 2);
    expect(startRunCall('refreshed', 10_000)).to.equal(refreshed);
    startRunCall('new', 10_001);
    expect(startRunCall('evicted', 10_002)).not.to.equal(evicted);
    expect(startRunCall('refreshed', 10_003)).to.equal(refreshed);
  });
});
