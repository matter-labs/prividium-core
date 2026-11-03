import Fastify from 'fastify';
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import pino from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyServer } from '#build-app';
import { EVM_CALL_PARAMS } from '#chains/evm/rpc/index';
import { FORBIDDEN_ERROR_CODE, INVALID_REQUEST_ERROR_CODE, UNAUTHORIZED_ERROR_CODE } from '#rpc/constants';
import { ForbiddenRpcError } from '#rpc/errors';
import { openToPublic } from '#rpc/generic-handlers/open-to-public';
import { MAX_RPC_BATCH_SIZE } from '#rpc/json-rpc';
import type { NodeRpc } from '#rpc/node-rpc';
import { RpcCallHandler, type RpcContext } from '#rpc/rpc-service';
import { UnauthorizedError } from '#utils/error-types';
import { type RegularRpcRoutesOptions, regularRpcRoutes } from './regular-rpc-routes';

const apps: FastifyServer[] = [];

function buildTestApp(): FastifyServer {
    const app = Fastify({ loggerInstance: pino({ level: 'silent' }) }).withTypeProvider<ZodTypeProvider>();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    apps.push(app);
    return app;
}

afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
});

const METHOD_NAMES = new Set(['eth_chainId']);

function chainIdHandlers(delegate: NodeRpc['delegate'], request: { log: RpcContext['logger'] }) {
    return new RpcCallHandler<RpcContext>([openToPublic('eth_chainId')], {
        targetRpc: { delegate },
        logger: request.log
    });
}

describe('regularRpcRoutes', () => {
    it('serves /rpc from the handlers the chain builds for each request', async () => {
        const delegate = vi.fn().mockResolvedValue({ jsonrpc: '2.0', id: 7, result: '0x1092' });
        const authenticate = vi.fn(async () => {});
        const handlersFor = vi.fn(async (request) => {
            expect(request.log).toBeDefined();
            return chainIdHandlers(delegate, request);
        }) satisfies RegularRpcRoutesOptions['handlersFor'];
        const app = buildTestApp();

        app.register(regularRpcRoutes, {
            prefix: '/rpc',
            callParams: EVM_CALL_PARAMS,
            preHandler: authenticate,
            handlersFor,
            methodNames: METHOD_NAMES
        });

        const response = await app.inject({
            method: 'POST',
            url: '/rpc',
            payload: { jsonrpc: '2.0', id: 7, method: 'eth_chainId', params: [] }
        });

        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ jsonrpc: '2.0', id: 7, result: '0x1092' });
        expect(authenticate).toHaveBeenCalledOnce();
        expect(handlersFor).toHaveBeenCalledOnce();
        expect(delegate).toHaveBeenCalledWith(7, 'eth_chainId', []);
    });

    it('does not mount service or wallet routes', async () => {
        const app = buildTestApp();

        app.register(regularRpcRoutes, {
            prefix: '/rpc',
            callParams: EVM_CALL_PARAMS,
            preHandler: async () => {},
            handlersFor: () => {
                throw new Error('not reached');
            },
            methodNames: METHOD_NAMES
        });

        const [service, wallet] = await Promise.all([
            app.inject({ method: 'POST', url: '/rpc/service', payload: {} }),
            app.inject({ method: 'POST', url: '/rpc/wallet/token', payload: {} })
        ]);

        expect(service.statusCode).toBe(404);
        expect(wallet.statusCode).toBe(404);
    });

    it('stops before the chain builds handlers when authentication fails', async () => {
        const delegate = vi.fn();
        const authenticate = vi.fn(async () => {
            throw new UnauthorizedError();
        });
        const handlersFor = vi.fn();
        const app = buildTestApp();

        app.register(regularRpcRoutes, {
            prefix: '/rpc',
            callParams: EVM_CALL_PARAMS,
            preHandler: authenticate,
            handlersFor,
            methodNames: METHOD_NAMES
        });

        const response = await app.inject({
            method: 'POST',
            url: '/rpc',
            payload: { jsonrpc: '2.0', id: 8, method: 'eth_chainId', params: [] }
        });

        expect(response.statusCode).toBe(200);
        expect(response.json()).toMatchObject({ id: 8, error: { code: UNAUTHORIZED_ERROR_CODE } });
        expect(authenticate).toHaveBeenCalledOnce();
        expect(handlersFor).not.toHaveBeenCalled();
        expect(delegate).not.toHaveBeenCalled();
    });

    it.each([
        ['null', null],
        ['named', { a: 1 }]
    ])('refuses a whole request with a call of %s params on a chain that takes lists only', async (_, params) => {
        const handlersFor = vi.fn();
        const app = buildTestApp();
        app.register(regularRpcRoutes, {
            prefix: '/rpc',
            callParams: EVM_CALL_PARAMS,
            preHandler: async () => {},
            handlersFor,
            methodNames: METHOD_NAMES
        });
        const odd = { jsonrpc: '2.0', id: 10, method: 'eth_chainId', params };

        for (const payload of [odd, [{ jsonrpc: '2.0', id: 9, method: 'eth_chainId', params: [] }, odd]]) {
            const response = await app.inject({ method: 'POST', url: '/rpc', payload });
            expect(response.json()).toMatchObject({ id: null, error: { code: INVALID_REQUEST_ERROR_CODE } });
        }
        expect(handlersFor).not.toHaveBeenCalled();
    });
});

describe('regularRpcRoutes response serialization', () => {
    function registerRoutes(delegate: NodeRpc['delegate'], preHandler = async () => {}): FastifyServer {
        const app = buildTestApp();
        app.register(regularRpcRoutes, {
            prefix: '/rpc',
            callParams: EVM_CALL_PARAMS,
            preHandler,
            handlersFor: async (request) => chainIdHandlers(delegate, request),
            methodNames: METHOD_NAMES
        });
        return app;
    }

    function chainIdCall(id: number) {
        return { jsonrpc: '2.0', id, method: 'eth_chainId', params: [] };
    }

    it('serializes a node result byte for byte', async () => {
        const upstream = {
            jsonrpc: '2.0',
            id: 1,
            result: { big: `0x${'f'.repeat(512)}`, nested: [{ topics: ['0x01'], removed: false }], none: null }
        };
        const app = registerRoutes(vi.fn().mockResolvedValue(upstream));

        const response = await app.inject({ method: 'POST', url: '/rpc', payload: chainIdCall(1) });

        expect(response.body).toBe(JSON.stringify(upstream));
    });

    it('serializes a null result', async () => {
        const upstream = { jsonrpc: '2.0', id: 1, result: null };
        const app = registerRoutes(vi.fn().mockResolvedValue(upstream));

        const response = await app.inject({ method: 'POST', url: '/rpc', payload: chainIdCall(1) });

        expect(response.body).toBe(JSON.stringify(upstream));
    });

    it('serializes a handler error with its data and key order', async () => {
        const app = registerRoutes(
            vi.fn().mockRejectedValue(new ForbiddenRpcError('Forbidden', 'rule', { reason: 'contract not allowed' }))
        );

        const response = await app.inject({ method: 'POST', url: '/rpc', payload: chainIdCall(2) });

        expect(response.body).toBe(
            JSON.stringify({
                jsonrpc: '2.0',
                id: 2,
                error: { message: 'Forbidden', code: FORBIDDEN_ERROR_CODE, data: { reason: 'contract not allowed' } }
            })
        );
    });

    it('serializes an error raised before the handler', async () => {
        const app = registerRoutes(vi.fn(), async () => {
            throw new UnauthorizedError();
        });

        const response = await app.inject({ method: 'POST', url: '/rpc', payload: chainIdCall(3) });

        expect(response.body).toBe(
            JSON.stringify({ jsonrpc: '2.0', id: 3, error: { code: UNAUTHORIZED_ERROR_CODE, message: 'Unauthorized' } })
        );
    });

    it('serializes a batch', async () => {
        const upstream = [
            { jsonrpc: '2.0', id: 4, result: '0x1092' },
            { jsonrpc: '2.0', id: 5, error: { code: -32000, message: 'execution reverted', data: '0x08c379a0' } }
        ];
        const app = registerRoutes(
            vi.fn().mockImplementation(async (id: number) => upstream.find((reply) => reply.id === id))
        );

        const response = await app.inject({ method: 'POST', url: '/rpc', payload: [chainIdCall(4), chainIdCall(5)] });

        expect(response.body).toBe(JSON.stringify(upstream));
    });

    it('forwards a node reply that does not follow the JSON-RPC shape', async () => {
        const upstream = { id: 6, result: '0x1' };
        const app = registerRoutes(vi.fn().mockResolvedValue(upstream));

        const response = await app.inject({ method: 'POST', url: '/rpc', payload: chainIdCall(6) });

        expect(response.body).toBe(JSON.stringify(upstream));
    });

    it('drops top-level keys that are not JSON-RPC response fields', async () => {
        const app = registerRoutes(
            vi.fn().mockResolvedValue({ jsonrpc: '2.0', id: 7, result: '0x1', repos: { users: 'internal' } })
        );

        const [single, batch] = await Promise.all([
            app.inject({ method: 'POST', url: '/rpc', payload: chainIdCall(7) }),
            app.inject({ method: 'POST', url: '/rpc', payload: [chainIdCall(7)] })
        ]);

        expect(single.body).toBe('{"jsonrpc":"2.0","id":7,"result":"0x1"}');
        expect(batch.body).toBe('[{"jsonrpc":"2.0","id":7,"result":"0x1"}]');
    });
});

describe('regularRpcRoutes batch validation', () => {
    const invalidRequest = { code: INVALID_REQUEST_ERROR_CODE };

    function registerRoutes(): FastifyServer {
        const app = buildTestApp();
        app.register(regularRpcRoutes, {
            prefix: '/rpc',
            callParams: EVM_CALL_PARAMS,
            preHandler: async () => {},
            handlersFor: async (request) => chainIdHandlers(vi.fn(), request),
            methodNames: METHOD_NAMES
        });
        return app;
    }

    function emptyBatch(length: number): Record<string, never>[] {
        return Array.from({ length }, () => ({}));
    }

    it('rejects a batch over the size limit before validating its items', async () => {
        const app = registerRoutes();

        const response = await app.inject({ method: 'POST', url: '/rpc', payload: emptyBatch(MAX_RPC_BATCH_SIZE + 1) });

        expect(response.statusCode).toBe(200);
        expect(response.json()).toMatchObject({
            error: { ...invalidRequest, message: `Batch too large: at most ${MAX_RPC_BATCH_SIZE} requests per batch` }
        });
    });

    it('still validates a batch at the size limit', async () => {
        const app = registerRoutes();

        const response = await app.inject({ method: 'POST', url: '/rpc', payload: emptyBatch(MAX_RPC_BATCH_SIZE) });

        expect(response.statusCode).toBe(200);
        expect(response.json()).toMatchObject({ error: { ...invalidRequest, message: 'Bad rpc request' } });
    });

    it('answers a huge malformed batch in constant time', async () => {
        const app = registerRoutes();
        const startedAt = performance.now();

        const response = await app.inject({ method: 'POST', url: '/rpc', payload: emptyBatch(100_000) });

        // Validating every item took ~2.7 s here before the size gate; the gate itself is O(1).
        expect(performance.now() - startedAt).toBeLessThan(1_000);
        expect(response.json()).toMatchObject({ error: invalidRequest });
    });
});
