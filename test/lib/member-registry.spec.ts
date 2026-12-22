import { expect } from 'chai';
import RedisMock from 'ioredis-mock';
import type { Redis } from 'ioredis';
import { startMemberRegistry } from '../../src/lib/member-registry.js';

describe('instance registry', () => {
  it('announces the connector address and keeps draining on subsequent heartbeats', async () => {
    const redis = Object.assign(new RedisMock(), {
      status: 'ready',
    }) as unknown as Redis;
    const key = 'browserless-mcp:member:d42:connector';
    const registry = startMemberRegistry({
      redis,
      tag: 'd42',
      surface: 'connector',
      ip: '10.1.2.3',
      intervalMs: 10,
    });
    try {
      for (let i = 0; i < 20 && !(await redis.exists(key)); i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(await redis.get(key)).to.equal(
        '{"ip":"10.1.2.3","state":"serving"}',
      );
      expect(await redis.smembers('browserless-mcp:members')).to.include('d42');
      expect(await redis.ttl(key)).to.be.within(29, 30);
      await registry.setDraining();
      expect(await redis.get(key)).to.equal(
        '{"ip":"10.1.2.3","state":"draining"}',
      );
      await redis.del(key);
      for (let i = 0; i < 20 && !(await redis.exists(key)); i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(await redis.get(key)).to.equal(
        '{"ip":"10.1.2.3","state":"draining"}',
      );
    } finally {
      registry.stop();
      await redis.del(key);
      await redis.srem('browserless-mcp:members', 'd42');
      await redis.quit();
    }
  });
});
