import Fastify, { type FastifyInstance } from 'fastify';
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EVM_CALL_PARAMS } from '#chains/evm/rpc/index';
import { rpcTransport } from '#routes/rpc-transport';
import { MAX_RPC_BATCH_SIZE, rpcRequestSchemaOf } from '#rpc/json-rpc';
import { type RpcLimitsConfig, rpcLimitsConfigSchema } from '#rpc/limits-config';
import type { AuthData } from './auth-data';
import { registerRateLimitForScope } from './rate-limit-middleware';
import { MAX_RPC_CONCURRENT_ITEMS, MAX_RPC_CONCURRENT_ITEMS_PER_ACTOR, registerRpcLimits } from './rpc-limits';

const rpcRequest = { jsonrpc: '2.0' as const, id: 1, method: 'eth_chainId', params: [] };
const batch = (count: number) => Array.from({ length: count }, (_, id) => ({ ...rpcRequest, id }));
const config = {
    enabled: true,
    ip: { max: 5000 },
    auth: { max: 100 },
    public: { max: 100 },
    user: { max: 100 },
    rpc: { max: 5 },
    m2m: { max: 3 },
    windowMs: 60_000
};

const apps: FastifyInstance[] = [];
afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function buildApp(
    options: {
        enabled?: boolean;
        ipLimit?: number;
        windowMs?: number;
        rpcMax?: number;
        limits?: Partial<RpcLimitsConfig>;
    } = {}
) {
    const limits = rpcLimitsConfigSchema.parse(options.limits ?? {});
    const app = Fastify().withTypeProvider<ZodTypeProvider>();
    apps.push(app);
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    app.decorateRequest('auth');
    app.addHook('preHandler', async (request) => {
        const type = request.headers['actor-type'] ?? 'anonymous';
        const id = request.headers['actor-id'] ?? 'caller';
        request.auth = {
            type,
            currentUser: () => ({
                id,
                roles: request.headers['role-scope']
                    ? [
                          {
                              roleName: 'test',
                              organizationId: request.headers['role-scope'] === 'zone' ? null : 'org-id',
                              systemPermissions: ['admin_read']
                          }
                      ]
                    : []
            }),
            currentApiKeyId: () => id,
            actorId: () => id
        } as unknown as AuthData;
    });
    const execute = vi.fn(async (request: { body: unknown }) => {
        const requests = Array.isArray(request.body) ? request.body : [request.body];
        const responses = requests.map((item) => ({ jsonrpc: '2.0' as const, id: item.id, result: '0x1' }));
        return Array.isArray(request.body) ? responses : responses[0]!;
    });
    await app.register(async (scope) => {
        if (options.ipLimit) {
            await registerRateLimitForScope(scope, { max: options.ipLimit, timeWindow: config.windowMs });
        }
        await registerRpcLimits(
            scope,
            {
                ...config,
                enabled: options.enabled ?? true,
                windowMs: options.windowMs ?? config.windowMs,
                rpc: { max: options.rpcMax ?? config.rpc.max }
            },
            limits
        );
        for (const prefix of ['/rpc', '/rpc/service', '/rpc/wallet']) {
            scope.register(rpcTransport, {
                prefix,
                path: prefix.includes('wallet') ? '/:token' : '/',
                role: 'rpc',
                maxBatchSize: limits.maxBatchSize,
                cors: prefix === '/rpc/service' ? false : { origin: '*' },
                preHandler: [],
                callParams: EVM_CALL_PARAMS,
                schema: prefix.includes('wallet') ? { body: rpcRequestSchemaOf(EVM_CALL_PARAMS) } : undefined,
                execute
            });
        }
    });
    await app.ready();
    const send = (
        payload: typeof rpcRequest | ReturnType<typeof batch> = rpcRequest,
        headers: Record<string, string> = {},
        url = '/rpc',
        remoteAddress = '192.0.2.1'
    ) => app.inject({ method: 'POST', url, payload, headers, remoteAddress });
    return { app, send, execute };
}

function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((complete) => {
        resolve = complete;
    });
    return { promise, resolve };
}

describe('RPC operation quotas', () => {
    it('charges each batch item and shares the budget with single calls', async () => {
        const { send, execute } = await buildApp();
        expect((await send(batch(3))).headers['x-ratelimit-remaining']).toBe('2');
        expect((await send()).headers['x-ratelimit-remaining']).toBe('1');
        expect((await send()).headers['x-ratelimit-remaining']).toBe('0');
        const denied = await send();
        expect(denied.statusCode).toBe(429);
        expect(denied.json().error.code).toBe('RATE_LIMIT_ERROR');
        expect(denied.headers['retry-after']).toBe('60');
        expect(execute).toHaveBeenCalledTimes(3);
    });

    it('rejects a whole batch when the remaining budget cannot cover it', async () => {
        const { send, execute } = await buildApp();
        await send(batch(4));
        const denied = await send(batch(2), { origin: 'https://dapp.example' });
        expect(denied.statusCode).toBe(429);
        expect(denied.headers['access-control-allow-origin']).toBe('*');
        expect(denied.headers['x-ratelimit-remaining']).toBe('0');
        expect(execute).toHaveBeenCalledOnce();
    });

    it('cannot exceed the budget with simultaneous batches', async () => {
        const { send, execute } = await buildApp();
        const responses = await Promise.all([send(batch(3)), send(batch(3))]);
        expect(responses.filter((response) => response.statusCode === 200).length).toBeLessThanOrEqual(1);
        expect(responses.every((response) => [200, 429].includes(response.statusCode))).toBe(true);
        expect(execute).toHaveBeenCalledTimes(responses.filter((response) => response.statusCode === 200).length);
    });

    it.each(['user', 'm2m_app'])('keys %s quotas by identity across IP addresses', async (type) => {
        const { send } = await buildApp();
        const max = type === 'user' ? 5 : 3;
        const headers = { 'actor-type': type, 'actor-id': 'a' };
        expect((await send(batch(max), headers)).statusCode).toBe(200);
        expect((await send(rpcRequest, headers, '/rpc', '192.0.2.2')).statusCode).toBe(429);
        expect((await send(rpcRequest, { ...headers, 'actor-id': 'b' })).statusCode).toBe(200);
    });

    it('isolates anonymous IPs and shares their quota across RPC routes', async () => {
        const { send } = await buildApp();
        await send(batch(5));
        expect((await send(rpcRequest, {}, '/rpc/service')).statusCode).toBe(429);
        expect((await send(rpcRequest, {}, '/rpc/wallet/token')).statusCode).toBe(429);
        expect((await send(rpcRequest, {}, '/rpc', '192.0.2.2')).statusCode).toBe(200);
    });

    it('restores the quota when the time window expires', async () => {
        const now = Date.now();
        const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
        const { send } = await buildApp({ windowMs: 10_000 });
        await send(batch(5));
        const denied = await send();
        expect(denied.statusCode).toBe(429);
        expect(denied.headers['retry-after']).toBe('10');
        expect(denied.headers['x-ratelimit-reset']).toBe('10');
        clock.mockReturnValue(now + 10_000);
        const restored = await send(batch(5));
        expect(restored.statusCode).toBe(200);
        expect(restored.headers['x-ratelimit-remaining']).toBe('0');
    });

    it('keeps the HTTP IP counter independent from the RPC item counter', async () => {
        const { send } = await buildApp({ ipLimit: 3 });
        expect((await send(batch(5))).statusCode).toBe(200);
        const actorDenied = await send();
        expect(actorDenied.statusCode).toBe(429);
        expect(actorDenied.headers['x-ratelimit-limit']).toBe('5');
        expect((await send(rpcRequest, { 'actor-type': 'service' })).statusCode).toBe(200);
        const ipDenied = await send(rpcRequest, { 'actor-type': 'service' });
        expect(ipDenied.statusCode).toBe(429);
        expect(ipDenied.headers['x-ratelimit-limit']).toBe('3');
    });

    it.each([true, false])('enforces the batch cap with rate limiting enabled=%s', async (enabled) => {
        const { send, execute } = await buildApp({ enabled });
        const headers = { 'actor-type': 'service' };
        expect((await send(batch(20), headers)).statusCode).toBe(200);
        const denied = await send(batch(21), headers);
        expect(denied.json().error.code).toBe(-32600);
        expect(execute).toHaveBeenCalledOnce();
        expect(MAX_RPC_BATCH_SIZE).toBe(20);
    });

    it('keeps wallet batches invalid', async () => {
        const { send, execute } = await buildApp();
        expect((await send(batch(1), {}, '/rpc/wallet/token')).json()).toHaveProperty('error');
        expect(execute).not.toHaveBeenCalled();
    });
});

describe('RPC concurrency limits', () => {
    it.each([
        'anonymous',
        'user',
        'm2m_app',
        'tenant',
        'service'
    ])('bounds %s operations across simultaneous requests and releases capacity', async (type) => {
        const { send, execute } = await buildApp({ enabled: false });
        const started = deferred();
        const finish = deferred();
        const original = execute.getMockImplementation()!;
        execute.mockImplementationOnce(async (request) => {
            started.resolve();
            await finish.promise;
            return original(request);
        });
        const headers = { 'actor-type': type, 'actor-id': 'a' };
        const pending = send(batch(20), headers).then((response) => response);
        try {
            await started.promise;
            const denied = await send(rpcRequest, headers);
            expect(denied.statusCode).toBe(429);
            expect(denied.headers['retry-after']).toBe('1');
            expect(denied.json().error.code).toBe('RATE_LIMIT_ERROR');
            expect(execute).toHaveBeenCalledOnce();
            if (type !== 'anonymous') {
                expect((await send(rpcRequest, headers, '/rpc/service', '192.0.2.2')).statusCode).toBe(429);
                expect((await send(rpcRequest, { ...headers, 'actor-id': 'b' })).statusCode).toBe(200);
            } else {
                expect((await send(rpcRequest, headers, '/rpc', '192.0.2.2')).statusCode).toBe(200);
            }
        } finally {
            finish.resolve();
            await pending;
        }
        expect((await send(batch(20), headers)).statusCode).toBe(200);
    });

    it('releases caller, global and ordinary capacity after a handler fails', async () => {
        const { send, execute } = await buildApp({
            enabled: false,
            limits: { maxConcurrentTotal: 21, reservedConcurrentTrusted: 1 }
        });
        execute.mockRejectedValueOnce(new Error('upstream failed'));
        expect((await send(batch(20))).json().error.code).toBe(-32603);
        expect((await send(batch(20))).statusCode).toBe(200);
        expect(execute).toHaveBeenCalledTimes(2);
    });

    it('holds capacity after a client disconnects until its handler finishes', async () => {
        const { app, send, execute } = await buildApp({ enabled: false });
        const url = await app.listen({ host: '127.0.0.1', port: 0 });
        const started = deferred();
        const finish = deferred();
        const original = execute.getMockImplementation()!;
        execute.mockImplementationOnce(async (request) => {
            started.resolve();
            await finish.promise;
            return original(request);
        });
        const controller = new AbortController();
        const pending = fetch(`${url}/rpc`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(batch(20)),
            signal: controller.signal
        });
        try {
            await started.promise;
            controller.abort();
            await expect(pending).rejects.toThrow();
            expect((await send(rpcRequest, {}, '/rpc', '127.0.0.1')).statusCode).toBe(429);
            expect(execute).toHaveBeenCalledOnce();
        } finally {
            finish.resolve();
        }
        await vi.waitFor(async () => {
            expect((await send(rpcRequest, {}, '/rpc', '127.0.0.1')).statusCode).toBe(200);
        });
    });

    it('bounds total work across actors and releases the global capacity', async () => {
        const { send, execute } = await buildApp({ enabled: false });
        const finish = deferred();
        const started = deferred();
        const batchCount = MAX_RPC_CONCURRENT_ITEMS / MAX_RPC_CONCURRENT_ITEMS_PER_ACTOR;
        const original = execute.getMockImplementation()!;
        execute.mockImplementation(async (request) => {
            if (execute.mock.calls.length === batchCount) started.resolve();
            await finish.promise;
            return original(request);
        });
        const pending = Array.from({ length: batchCount }, (_, id) =>
            send(batch(20), { 'actor-type': 'service', 'actor-id': String(id) }).then((response) => response)
        );
        try {
            await started.promise;
            expect((await send(rpcRequest, { 'actor-type': 'service', 'actor-id': 'extra' })).statusCode).toBe(429);
            expect(execute).toHaveBeenCalledTimes(batchCount);
        } finally {
            finish.resolve();
            await Promise.all(pending);
        }
        expect((await send(batch(20))).statusCode).toBe(200);
    });
});

describe('configured RPC safety limits', () => {
    it.each([
        true,
        false
    ])('supports 100-item batches with quotas enabled=%s without exceeding caller capacity', async (enabled) => {
        const { send, execute } = await buildApp({
            enabled,
            rpcMax: 300,
            limits: { maxBatchSize: 100, maxConcurrentPerActor: 100 }
        });
        const started = deferred();
        const finish = deferred();
        const original = execute.getMockImplementation()!;
        execute.mockImplementationOnce(async (request) => {
            started.resolve();
            await finish.promise;
            return original(request);
        });
        const headers = { 'actor-type': 'user' };
        const pending = send(batch(100), headers).then((response) => response);
        try {
            await started.promise;
            expect((await send(rpcRequest, headers)).statusCode).toBe(429);
            expect((await send(batch(101), headers)).json().error.code).toBe(-32600);
            expect(execute).toHaveBeenCalledOnce();
        } finally {
            finish.resolve();
            expect((await pending).statusCode).toBe(200);
        }
        expect((await send(batch(100), headers)).statusCode).toBe(200);
        if (enabled) {
            expect((await send(batch(100), headers)).statusCode).toBe(429);
            expect(execute).toHaveBeenCalledTimes(2);
        }
    });

    it.each([
        true,
        false
    ])('reserves trusted capacity inside the global cap with quotas enabled=%s', async (enabled) => {
        const { send, execute } = await buildApp({ enabled, rpcMax: 20 });
        const finish = deferred();
        const original = execute.getMockImplementation()!;
        execute.mockImplementation(async (request) => {
            await finish.promise;
            return original(request);
        });
        const pending = Array.from({ length: 45 }, (_, id) =>
            send(batch(20), { 'actor-type': 'user', 'actor-id': String(id) }).then((response) => response)
        );
        try {
            await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(45));
            expect((await send(rpcRequest, { 'actor-type': 'user', 'actor-id': 'extra' })).statusCode).toBe(429);
            expect(
                (await send(rpcRequest, { 'actor-type': 'user', 'actor-id': 'org-admin', 'role-scope': 'org' }))
                    .statusCode
            ).toBe(429);
            const trusted = [
                { 'actor-type': 'user', 'actor-id': 'zone-admin', 'role-scope': 'zone' },
                ...Array.from({ length: 4 }, (_, id) => ({ 'actor-type': 'service', 'actor-id': `service-${id}` }))
            ];
            for (const headers of trusted) pending.push(send(batch(20), headers).then((response) => response));
            await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(50));
            const denied = await send(rpcRequest, { 'actor-type': 'service', 'actor-id': 'extra' });
            expect(denied.statusCode).toBe(429);
            expect(denied.headers['retry-after']).toBe('1');
        } finally {
            finish.resolve();
            expect((await Promise.all(pending)).every((response) => response.statusCode === 200)).toBe(true);
        }
        expect((await send(batch(20), { 'actor-type': 'user', 'actor-id': 'retry' })).statusCode).toBe(200);
    });

    it('applies configured smaller totals and reservations', async () => {
        const { send, execute } = await buildApp({
            enabled: false,
            limits: { maxBatchSize: 2, maxConcurrentPerActor: 2, maxConcurrentTotal: 5, reservedConcurrentTrusted: 1 }
        });
        const finish = deferred();
        const original = execute.getMockImplementation()!;
        execute.mockImplementation(async (request) => {
            await finish.promise;
            return original(request);
        });
        const pending = ['a', 'b'].map((id) =>
            send(batch(2), { 'actor-type': 'user', 'actor-id': id }).then((response) => response)
        );
        try {
            await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
            expect((await send()).statusCode).toBe(429);
            pending.push(send(rpcRequest, { 'actor-type': 'service', 'actor-id': 's' }).then((response) => response));
            await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(3));
            expect((await send(rpcRequest, { 'actor-type': 'service', 'actor-id': 'other' })).statusCode).toBe(429);
        } finally {
            finish.resolve();
            await Promise.all(pending);
        }
    });
});
