import rateLimit from '@fastify/rate-limit';
import type { FastifyInstance } from 'fastify';
import { type RpcLimitsConfig, rpcLimitsConfigSchema } from '#rpc/limits-config';
import { RateLimitError } from '#utils/error-types';
import { actorKeyGenerator, actorMax, isTrustedActor, type RateLimitConfig } from './rate-limit-middleware';

export { MAX_RPC_CONCURRENT_ITEMS, MAX_RPC_CONCURRENT_ITEMS_PER_ACTOR } from '#rpc/limits-config';

export async function registerRpcLimits(
    app: FastifyInstance,
    config: RateLimitConfig | undefined,
    limits: Partial<RpcLimitsConfig> = {}
) {
    registerConcurrencyLimit(app, rpcLimitsConfigSchema.parse(limits));
    if (!config?.enabled) return;

    await app.register(rateLimit, { global: false });
    const consume = app.createRateLimit({
        max: actorMax(config),
        timeWindow: config.windowMs,
        keyGenerator: actorKeyGenerator,
        allowList: isTrustedActor
    });

    app.addHook('preHandler', async (request, reply) => {
        const count = rpcItemCount(request.body);
        for (let i = 0; i < count; i++) {
            const result = await consume(request);
            if (result.isAllowed) return;

            reply.header('x-ratelimit-limit', result.max);
            reply.header('x-ratelimit-remaining', result.remaining);
            reply.header('x-ratelimit-reset', result.ttlInSeconds);
            if (result.isExceeded) {
                reply.header('retry-after', result.ttlInSeconds);
                throw new RateLimitError(`Rate limit exceeded. Try again in ${result.ttlInSeconds} seconds.`);
            }
        }
    });
}

function registerConcurrencyLimit(app: FastifyInstance, limits: RpcLimitsConfig) {
    const activeByActor = new Map<string, number>();
    let activeTotal = 0;
    let activeUntrusted = 0;

    app.addHook('onRoute', (route) => {
        if (route.method !== 'POST') return;
        const handler = route.handler;
        route.handler = async function (request, reply) {
            const count = rpcItemCount(request.body);
            const key = actorKeyGenerator(request);
            const active = activeByActor.get(key) ?? 0;
            const trusted = isTrustedActor(request);
            if (
                active + count > limits.maxConcurrentPerActor ||
                activeTotal + count > limits.maxConcurrentTotal ||
                (!trusted && activeUntrusted + count > limits.maxConcurrentTotal - limits.reservedConcurrentTrusted)
            ) {
                reply.header('retry-after', 1);
                throw new RateLimitError('Too many concurrent RPC operations. Try again in 1 second.');
            }

            activeByActor.set(key, active + count);
            activeTotal += count;
            if (!trusted) activeUntrusted += count;
            // A disconnected client must not free capacity while its upstream work is still running.
            try {
                return await handler.call(this, request, reply);
            } finally {
                activeTotal -= count;
                if (!trusted) activeUntrusted -= count;
                const remaining = activeByActor.get(key)! - count;
                if (remaining === 0) activeByActor.delete(key);
                else activeByActor.set(key, remaining);
            }
        };
    });
}

function rpcItemCount(body: unknown): number {
    return Array.isArray(body) ? Math.max(1, body.length) : 1;
}
