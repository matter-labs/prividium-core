import pino from 'pino';
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { AuthData } from '#middleware/auth-data';
import type { RpcTransportRequest } from '#routes/rpc-transport';
import { testRpcServices } from '#test/rpc/evm-surface';
import { type FakeNode, fakeNode } from '#test/rpc/fake-node';
import type { ChainRpcSurface } from './chain-rpc';
import { FORBIDDEN_ERROR_CODE, METHOD_NOT_FOUND_ERROR_CODE, UNAUTHORIZED_ERROR_CODE } from './constants';
import { tableRpc } from './table-rpc';

const table = tableRpc({ chain_status: 'public', chain_history: 'authenticated', chain_submit: 'refused' });

let node: FakeNode;
let surface: ChainRpcSurface;

beforeAll(async () => {
    node = await fakeNode(() => ({ result: 'from the node' }));
    surface = table(testRpcServices({ nodeUrl: node.url }));
});

afterEach(() => {
    node.calls.length = 0;
});

afterAll(async () => {
    await node.close();
});

function requestBy(auth: AuthData): RpcTransportRequest {
    return { auth, log: pino({ level: 'silent' }) } as unknown as RpcTransportRequest;
}

const anonymous = requestBy(new AuthData({ targetType: 'anonymous', expiresAt: new Date(), authMethod: 'session' }));
const signedIn = requestBy(
    new AuthData({
        m2mApp: { id: 'app-1', ownerOrganizationId: null } as never,
        targetType: 'm2m_app',
        expiresAt: new Date(),
        authMethod: 'api_key'
    })
);
const user = requestBy(
    new AuthData({ user: { id: 'user-1' } as never, targetType: 'user', expiresAt: new Date(), authMethod: 'session' })
);
const tenant = requestBy(
    new AuthData({
        tenant: { id: 'tenant-1' } as never,
        targetType: 'tenant',
        expiresAt: new Date(),
        authMethod: 'session'
    })
);

const call = (method: string, params?: unknown) => ({
    jsonrpc: '2.0',
    id: 1,
    method,
    ...(params === undefined ? {} : { params })
});

describe('tableRpc', () => {
    it('lists the table as the only method names a metric label may take', () => {
        expect([...surface.methodNames]).toEqual(['chain_status', 'chain_history', 'chain_submit']);
    });

    it('serves only /rpc', () => {
        expect(surface.service).toBeUndefined();
        expect(surface.wallet).toBeUndefined();
    });

    it.each([
        ['an RPC observer', { rpcObserverFor: () => undefined }],
        ['an RPC authorizer', { authorizerFor: () => ({}) as never }]
    ])("refuses a feature's %s, which no table runs", (_, hook) => {
        expect(() => table(testRpcServices({ nodeUrl: node.url, ...hook }))).toThrow(
            'runs no rpcObserverFor or rpcAuthorizerFor'
        );
    });

    it.each([
        ['absent', undefined],
        ['named', { from: 2 }],
        ['positional', [2]],
        ['null', null]
    ])('forwards a public method to the node with its params as sent: %s', async (_, params) => {
        const response = await (await surface.proxy(anonymous)).handle(call('chain_status', params));

        expect(response).toEqual({ jsonrpc: '2.0', id: 1, result: 'from the node' });
        expect(node.calls).toEqual([
            params === undefined ? { id: 1, method: 'chain_status' } : { id: 1, method: 'chain_status', params }
        ]);
    });

    it('refuses an authenticated method to an anonymous caller', async () => {
        const refused = await (await surface.proxy(anonymous)).handle(call('chain_history', { from: 2 }));

        expect(refused).toMatchObject({ id: 1, error: { code: UNAUTHORIZED_ERROR_CODE } });
        expect(node.calls).toEqual([]);
    });

    it.each([
        ['an application', signedIn],
        ['a user', user],
        ['a tenant', tenant]
    ])('forwards an authenticated method for %s', async (_, caller) => {
        const served = await (await surface.proxy(caller)).handle(call('chain_history', { from: 2 }));

        expect(served).toEqual({ jsonrpc: '2.0', id: 1, result: 'from the node' });
        expect(node.calls).toHaveLength(1);
    });

    it("trims a forwarded method's result and passes the node's error through as it came", async () => {
        const answers = [
            { result: { height: 7, everything: 'secret' } },
            { error: { code: -32602, message: 'invalid parameters' } }
        ];
        const tipNode = await fakeNode(() => answers.shift() ?? {});
        onTestFinished(() => tipNode.close());
        const trimmed = tableRpc({
            chain_tip: { access: 'public', result: (result) => ({ height: (result as { height: number }).height }) }
        })(testRpcServices({ nodeUrl: tipNode.url }));
        const handlers = await trimmed.proxy(anonymous);

        expect(await handlers.handle(call('chain_tip'))).toEqual({ jsonrpc: '2.0', id: 1, result: { height: 7 } });
        expect(await handlers.handle(call('chain_tip', []))).toEqual({
            jsonrpc: '2.0',
            id: 1,
            error: { code: -32602, message: 'invalid parameters' }
        });
        expect(tipNode.calls).toHaveLength(2);
    });

    it.each([
        ['a refused method', 'chain_submit', FORBIDDEN_ERROR_CODE],
        ['a method the table does not list', 'eth_chainId', METHOD_NOT_FOUND_ERROR_CODE]
    ])('answers %s without reaching the node, whatever its params', async (_, method, code) => {
        const handlers = await surface.proxy(signedIn);

        for (const params of [undefined, { payload: 'AAAA' }, ['AAAA']]) {
            expect(await handlers.handle(call(method, params))).toMatchObject({ id: 1, error: { code } });
        }
        expect(node.calls).toEqual([]);
    });

    it('decides each call of a batch on its own', async () => {
        const responses = await (await surface.proxy(anonymous)).handle([
            { ...call('chain_status'), id: 1 },
            { ...call('chain_submit', { payload: 'AAAA' }), id: 2 }
        ]);

        expect(responses).toEqual([
            { jsonrpc: '2.0', id: 1, result: 'from the node' },
            expect.objectContaining({ id: 2, error: expect.objectContaining({ code: FORBIDDEN_ERROR_CODE }) })
        ]);
    });
});
