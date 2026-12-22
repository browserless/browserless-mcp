import type { Redis } from 'ioredis';

export function startMemberRegistry({
  redis,
  tag,
  surface,
  ip,
  intervalMs = 10_000,
}: {
  redis: Redis;
  tag: string;
  surface: 'full' | 'connector';
  ip: string;
  intervalMs?: number;
}) {
  const key = `browserless-mcp:member:${tag}:${surface}`;
  let state = 'serving';
  let pending: Promise<void> | undefined;
  const publish = async () => {
    try {
      const replies = await redis
        .pipeline()
        .set(key, JSON.stringify({ ip, state }), 'EX', 30)
        .sadd('browserless-mcp:members', tag)
        .exec();
      if (replies?.some(([err]) => err)) throw new Error();
    } catch {
      console.warn('[owner] member registry heartbeat failed');
    }
  };
  const heartbeat = () => {
    if (pending || redis.status !== 'ready') return;
    pending = publish().finally(() => {
      pending = undefined;
    });
  };
  const timer = setInterval(heartbeat, intervalMs).unref();
  redis.on('ready', heartbeat);
  heartbeat();
  return {
    stop() {
      clearInterval(timer);
      redis.off('ready', heartbeat);
    },
    async setDraining() {
      state = 'draining';
      if (redis.status === 'ready') await publish();
    },
  };
}
