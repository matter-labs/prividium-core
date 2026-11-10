import Fastify from 'fastify';
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import pino from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyServer } from '#build-app';
import { type Authorizer, type AuthorizerFactory, RpcAuthorizer } from '#chains/evm/rpc/permissions/index';
import { INTERNAL_RPC_ERROR, INVALID_REQUEST_ERROR_CODE, METHOD_NOT_FOUND_ERROR_CODE } from '#rpc/constants';
import { tableRpc } from '#rpc/table-rpc';
import { evmSurface, testRpcServices } from '#test/rpc/evm-surface';
import { rpcRoutes } from './rpc-routes';

const apps: FastifyServer[] = [];

function buildPreset(walletRpcEnabled: boolean, authorizerFor?: AuthorizerFactory): FastifyServer {
    const app = Fastify({ loggerInstance: pino({ level: 'silent' }) }).withTypeProvider<ZodTypeProvider>();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    apps.push(app);

    app.register(rpcRoutes, {
        prefix: '/rpc',
        surface: evmSurface(authorizerFor === undefined ? {} : { authorizerFor }),
        sessionAuthValidator: NO_SESSION_CHECK,
        walletRpcEnabled
    });
    return app;
}

const NO_SESSION_CHECK = { buildSyncHook: () => async () => {} } as never;

function buildTableApp(walletRpcEnabled: boolean): FastifyServer {
    const app = Fastify({ loggerInstance: pino({ level: 'silent' }) }).withTypeProvider<ZodTypeProvider>();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    apps.push(app);
    app.register(rpcRoutes, {
        prefix: '/rpc',
        surface: tableRpc({ chain_status: 'public' })(testRpcServices()),
        sessionAuthValidator: NO_SESSION_CHECK,
        walletRpcEnabled
    });
    return app;
}

afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
});

describe('rpcRoutes preset', () => {
    it('mounts every upstream RPC surface at its established path', async () => {
        const app = buildPreset(true);
        await app.ready();

        expect(app.hasRoute({ method: 'POST', url: '/rpc' })).toBe(true);
        expect(app.hasRoute({ method: 'POST', url: '/rpc/service' })).toBe(true);
        expect(app.hasRoute({ method: 'POST', url: '/rpc/wallet/:token' })).toBe(true);
    });

    it('mounts only /rpc for a chain without service or wallet routes', async () => {
        const app = buildTableApp(false);
        await app.ready();

        expect(app.hasRoute({ method: 'POST', url: '/rpc' })).toBe(true);
        expect(app.hasRoute({ method: 'POST', url: '/rpc/service' })).toBe(false);
        expect(app.hasRoute({ method: 'POST', url: '/rpc/wallet/:token' })).toBe(false);
    });

    it('fails the boot when wallet RPC is on for a chain without a wallet route', async () => {
        await expect(buildTableApp(true).ready()).rejects.toThrow(
            'WALLETS_API_ENABLED is on, but the chain serves no wallet RPC'
        );
    });

    it('drops the wallet surface when wallet RPC is off', async () => {
        const app = buildPreset(false);
        await app.ready();

        expect(app.hasRoute({ method: 'POST', url: '/rpc' })).toBe(true);
        expect(app.hasRoute({ method: 'POST', url: '/rpc/service' })).toBe(true);
        expect(app.hasRoute({ method: 'POST', url: '/rpc/wallet/:token' })).toBe(false);
    });

    it('answers a notification or a batch on the wallet surface with one invalid request error', async () => {
        const app = buildPreset(true);
        const call = { jsonrpc: '2.0', method: 'eth_chainId', params: [] };

        const responses = await Promise.all(
            [call, [{ ...call, id: 1 }]].map((payload) =>
                app.inject({ method: 'POST', url: '/rpc/wallet/token', payload })
            )
        );

        for (const response of responses) {
            expect(response.statusCode).toBe(200);
            expect(response.json()).toEqual({
                jsonrpc: '2.0',
                id: null,
                error: { code: INVALID_REQUEST_ERROR_CODE, message: 'Invalid Request' }
            });
        }
    });

    it('answers each malformed item of a batch on the service surface with its own invalid request error', async () => {
        const app = buildPreset(true);

        const response = await app.inject({ method: 'POST', url: '/rpc/service', payload: [null, 7] });

        const invalidRequest = {
            jsonrpc: '2.0',
            id: null,
            error: { code: INVALID_REQUEST_ERROR_CODE, message: 'Invalid Request' }
        };
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual([invalidRequest, invalidRequest]);
    });
});

describe('rpcRoutes authorizer', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    // Refused locally, after the route has asked the authorizer which handler set applies.
    const callUnknownMethod = (app: FastifyServer) =>
        app.inject({
            method: 'POST',
            url: '/rpc',
            payload: { jsonrpc: '2.0', id: 1, method: 'unknown_method', params: [] }
        });

    it('decides with the core authorizer when no feature supplies one', async () => {
        const core = vi.spyOn(RpcAuthorizer.prototype, 'hasFullSequencerAccess').mockResolvedValue(false);

        await callUnknownMethod(buildPreset(false));

        expect(core).toHaveBeenCalledOnce();
    });

    it('decides with the supplied authorizer, which is handed the core one', async () => {
        const core = vi.spyOn(RpcAuthorizer.prototype, 'hasFullSequencerAccess');
        const hasFullSequencerAccess = vi.fn().mockResolvedValue(false);
        const authorizerFor = vi.fn<AuthorizerFactory>(() => ({ hasFullSequencerAccess }) as unknown as Authorizer);

        await callUnknownMethod(buildPreset(false, authorizerFor));

        expect(hasFullSequencerAccess).toHaveBeenCalledOnce();
        expect(authorizerFor).toHaveBeenCalledOnce();
        expect(authorizerFor.mock.calls[0]?.[1]).toBeInstanceOf(RpcAuthorizer);
        expect(core).not.toHaveBeenCalled();
    });

    it('answers an internal error without reaching the node when the supplied factory throws', async () => {
        const upstream = vi.spyOn(globalThis, 'fetch');
        const authorizerFor = vi.fn<AuthorizerFactory>(() => {
            throw new Error('feature authorizer unavailable');
        });

        const response = await buildPreset(false, authorizerFor).inject({
            method: 'POST',
            url: '/rpc',
            payload: { jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }
        });

        expect(authorizerFor).toHaveBeenCalledOnce();
        expect(response.json()).toMatchObject({ id: 1, error: { code: INTERNAL_RPC_ERROR } });
        expect(upstream).not.toHaveBeenCalled();
    });

    // The wallet surface authorizes against a token's allowances, which `Authorizer` does not model.
    it('leaves the wallet surface on its own authorizer', async () => {
        const authorizerFor = vi.fn<AuthorizerFactory>();
        const app = buildPreset(true, authorizerFor);
        app.addHook('onRequest', async (request) => {
            request.repos = {
                users: { getByWalletToken: vi.fn().mockResolvedValue({ id: 'u1', organizationId: null }) }
            } as never;
        });

        const response = await app.inject({
            method: 'POST',
            url: '/rpc/wallet/token',
            payload: { jsonrpc: '2.0', id: 1, method: 'unknown_method', params: [] }
        });

        expect(response.json()).toMatchObject({ id: 1, error: { code: METHOD_NOT_FOUND_ERROR_CODE } });
        expect(authorizerFor).not.toHaveBeenCalled();
    });
});
