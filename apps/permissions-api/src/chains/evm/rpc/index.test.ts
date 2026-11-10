import pino from 'pino';
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { TargetRpc } from '#chains/evm/rpc/target-rpc';
import { AuthData } from '#middleware/auth-data';
import type { RpcTransportRequest } from '#routes/rpc-transport';
import { INVALID_REQUEST_ERROR_CODE, METHOD_NOT_FOUND_ERROR_CODE } from '#rpc/constants';
import { NodeRpcClient } from '#rpc/node-rpc';
import { evmSurface } from '#test/rpc/evm-surface';
import { type FakeNode, fakeNode } from '#test/rpc/fake-node';
import type { TargetChainType } from '#utils/target-chain';
import type { Authorizer, AuthorizerFactory } from './permissions';
import type { EvmRpcSettings } from './settings';

const request = {
    auth: new AuthData({
        m2mApp: { id: 'app-1', ownerOrganizationId: null } as never,
        targetType: 'm2m_app',
        expiresAt: new Date(),
        authMethod: 'api_key'
    }),
    repos: {},
    headers: {},
    log: pino({ level: 'silent' })
} as unknown as RpcTransportRequest;

let node: FakeNode;

beforeAll(async () => {
    node = await fakeNode();
});

afterEach(() => {
    node.calls.length = 0;
    vi.restoreAllMocks();
});

afterAll(async () => {
    await node.close();
});

function surfaceWith(fullSequencerAccess: boolean, variant?: TargetChainType, settings?: Partial<EvmRpcSettings>) {
    return evmSurface({ nodeUrl: node.url, authorizerFor: authorizerWith(fullSequencerAccess) }, variant, settings);
}

function authorizerWith(fullSequencerAccess: boolean): AuthorizerFactory {
    return () => ({ hasFullSequencerAccess: async () => fullSequencerAccess }) as unknown as Authorizer;
}

const call = (method: string, params: unknown = []) => ({
    jsonrpc: '2.0',
    id: 1,
    method,
    ...(params === undefined ? {} : { params })
});

describe('evmRpc', () => {
    it("lists every method of the proxy's, the service's and the wallet's routes", () => {
        const { methodNames } = evmSurface();

        expect(methodNames).toContain('eth_chainId');
        expect(methodNames).toContain('debug_traceCall');
        expect(methodNames).toContain('eth_supportedEntryPoints');
        expect(methodNames).toContain('eth_mining');
        expect(methodNames).toContain('prividium_tokenSupplyDisclosure');
    });

    it('serves the service and wallet routes', () => {
        const { service, wallet } = evmSurface();

        expect(service).toBeDefined();
        expect(wallet).toBeDefined();
    });

    it('forwards an unlisted method for a caller with full sequencer access, and refuses it otherwise', async () => {
        expect(await (await surfaceWith(true).proxy(request)).handle(call('zks_unknownMethod'))).toEqual({
            jsonrpc: '2.0',
            id: 1,
            result: '0x1'
        });
        expect(await (await surfaceWith(false).proxy(request)).handle(call('zks_unknownMethod'))).toMatchObject({
            error: { code: METHOD_NOT_FOUND_ERROR_CODE }
        });
        expect(node.calls).toHaveLength(1);
    });

    it('forwards through a node client of its own variant', async () => {
        const delegate = vi.spyOn(NodeRpcClient.prototype, 'delegate');

        await (await surfaceWith(false, 'besu').proxy(request)).handle(call('eth_chainId'));

        expect(delegate.mock.contexts.map((client) => (client as TargetRpc).chainType)).toEqual(['besu']);
    });

    it('answers a bundler method as disabled when the app runs no bundler', async () => {
        const response = await (await surfaceWith(false).proxy(request)).handle(call('eth_supportedEntryPoints'));

        expect(response).toMatchObject({
            id: 1,
            error: { code: METHOD_NOT_FOUND_ERROR_CODE, message: 'Bundler is not enabled' }
        });
    });

    it('refuses named or null params as an invalid request without reaching the node, refused method included', async () => {
        const handlers = await surfaceWith(false).proxy(request);

        for (const odd of [
            call('eth_chainId', {}),
            call('eth_chainId', null),
            call('debug_traceCall', { to: '0x1' })
        ]) {
            expect(await handlers.handle(odd)).toMatchObject({ id: 1, error: { code: INVALID_REQUEST_ERROR_CODE } });
        }
        expect(node.calls).toEqual([]);
    });

    it('refuses named or null params in a service or wallet batch as an invalid request, item by item', async () => {
        const surface = surfaceWith(false);
        const batch = [
            { ...call('eth_chainId', { a: 1 }), id: 1 },
            { ...call('eth_chainId', null), id: 2 }
        ];
        const invalid = [1, 2].map((id) => ({
            jsonrpc: '2.0',
            id,
            error: { code: INVALID_REQUEST_ERROR_CODE, message: 'Invalid Request' }
        }));

        expect(await surface.service?.(request).handle(batch)).toEqual(invalid);
        expect(await surface.wallet?.(request, { id: 'user-1', organizationId: null } as never).handle(batch)).toEqual(
            invalid
        );
        expect(node.calls).toEqual([]);
    });

    it('refuses named params to an unlisted method as an invalid request for a caller with full sequencer access', async () => {
        const handlers = await surfaceWith(true).proxy(request);

        expect(await handlers.handle(call('zks_unknownMethod', { a: 1 }))).toMatchObject({
            id: 1,
            error: { code: INVALID_REQUEST_ERROR_CODE }
        });
        expect(node.calls).toEqual([]);
    });

    it('forwards an eth_* call sent without params as an empty list', async () => {
        await (await surfaceWith(false).proxy(request)).handle(call('eth_chainId', undefined));

        expect(node.calls).toEqual([{ id: 1, method: 'eth_chainId', params: [] }]);
    });

    it('does not serve the disclosure methods when the app turns them off', async () => {
        const handlers = await surfaceWith(false).proxy(request);

        expect(await handlers.handle(call('prividium_tokenSupplyDisclosure'))).toMatchObject({
            error: { code: METHOD_NOT_FOUND_ERROR_CODE }
        });
    });

    it('sends bundler calls to the bundler the app names', async () => {
        const bundler = await fakeNode(() => ({ result: [] }));
        onTestFinished(() => bundler.close());

        await (await surfaceWith(false, 'zksync-os', { bundlerRpcUrl: bundler.url }).proxy(request)).handle(
            call('eth_supportedEntryPoints')
        );

        expect(bundler.calls).toEqual([{ id: 1, method: 'eth_supportedEntryPoints', params: [] }]);
        expect(node.calls).toEqual([]);
    });
});
