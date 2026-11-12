import { checkedMethod, type TransactionAction } from '@repo/api-kit';
import pino from 'pino';
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { z } from 'zod/v4';
import { AuthData } from '#middleware/auth-data';
import type { RpcTransportRequest } from '#routes/rpc-transport';
import { testRpcServices } from '#test/rpc/evm-surface';
import { type FakeNode, fakeNode } from '#test/rpc/fake-node';
import type { ChainRpcSurface } from './chain-rpc';
import {
    BAD_RPC_PARAMS_ERROR_CODE,
    FORBIDDEN_ERROR_CODE,
    METHOD_NOT_FOUND_ERROR_CODE,
    UNAUTHORIZED_ERROR_CODE
} from './constants';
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
        m2mApp: { id: 'app-1', ownerOrganizationId: null, roles: [] } as never,
        targetType: 'm2m_app',
        expiresAt: new Date(),
        authMethod: 'api_key'
    })
);
const user = requestBy(
    new AuthData({
        user: { id: 'user-1', roles: [] } as never,
        targetType: 'user',
        expiresAt: new Date(),
        authMethod: 'session'
    })
);
const tenant = requestBy(
    new AuthData({
        tenant: { id: 'tenant-1', defaultRoles: [] } as never,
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
            chain_tip: checkedMethod({
                access: 'public',
                result: (result) => ({ height: (result as { height: number }).height })
            })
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

    it('forwards every listed method as sent to a caller with full sequencer access, one it refuses included', async () => {
        const fullAccess = requestBy(
            new AuthData({
                user: {
                    id: 'user-4',
                    organizationId: null,
                    roles: [{ organizationId: null, systemPermissions: ['full_sequencer_rpc_access'] }],
                    wallets: []
                } as never,
                targetType: 'user',
                expiresAt: new Date(),
                authMethod: 'session'
            })
        );
        const handlers = await surface.proxy(fullAccess);

        expect(await handlers.handle(call('chain_submit', { payload: 'AAAA' }))).toEqual({
            jsonrpc: '2.0',
            id: 1,
            result: 'from the node'
        });
        expect(await handlers.handle(call('eth_chainId'))).toMatchObject({
            error: { code: METHOD_NOT_FOUND_ERROR_CODE }
        });
        expect(node.calls).toEqual([{ id: 1, method: 'chain_submit', params: { payload: 'AAAA' } }]);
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

describe('tableRpc checked methods', () => {
    const wallet = '0x00000000000000000000000000000000000000aa';
    const owner = requestBy(
        new AuthData({
            user: { id: 'user-2', roles: [], wallets: [{ walletAddress: wallet }] } as never,
            targetType: 'user',
            expiresAt: new Date(),
            authMethod: 'session'
        })
    );
    const checked = tableRpc({
        chain_entries: checkedMethod({
            access: 'authenticated',
            params: z.strictObject({ owner: z.string() }),
            allows: async ({ owner }, caller) => (await caller.wallets()).includes(owner),
            result: async (result, caller) => ({ result, seenBy: await caller.wallets() })
        })
    });

    it('refuses a call its check refuses, before the node sees it', async () => {
        const refused = await (await checked(testRpcServices({ nodeUrl: node.url })).proxy(owner)).handle(
            call('chain_entries', { owner: 'someone-else' })
        );

        expect(refused).toMatchObject({ id: 1, error: { code: FORBIDDEN_ERROR_CODE } });
        expect(node.calls).toEqual([]);
    });

    it('asks an anonymous caller to sign in before it runs the check', async () => {
        const refused = await (await checked(testRpcServices({ nodeUrl: node.url })).proxy(anonymous)).handle(
            call('chain_entries', { owner: wallet })
        );

        expect(refused).toMatchObject({ id: 1, error: { code: UNAUTHORIZED_ERROR_CODE } });
        expect(node.calls).toEqual([]);
    });

    it('asks an anonymous caller to sign in before it reads the params', async () => {
        let reads = 0;
        const counted = tableRpc({
            chain_entries: checkedMethod({
                access: 'authenticated',
                params: z.strictObject({ owner: z.string() }).refine(() => {
                    reads += 1;
                    return true;
                })
            })
        });

        const refused = await (await counted(testRpcServices({ nodeUrl: node.url })).proxy(anonymous)).handle(
            call('chain_entries', { owner: wallet })
        );

        expect(refused).toMatchObject({ id: 1, error: { code: UNAUTHORIZED_ERROR_CODE } });
        expect(reads).toBe(0);
        expect(node.calls).toEqual([]);
    });

    it('forwards a call its check allows and shows the caller what it makes of the result', async () => {
        const served = await (await checked(testRpcServices({ nodeUrl: node.url })).proxy(owner)).handle(
            call('chain_entries', { owner: wallet })
        );

        expect(served).toEqual({ jsonrpc: '2.0', id: 1, result: { result: 'from the node', seenBy: [wallet] } });
        expect(node.calls).toEqual([{ id: 1, method: 'chain_entries', params: { owner: wallet } }]);
    });

    it.each([
        ['a second spelling of a checked param', { owner: wallet, Owner: 'someone-else' }],
        ['positional params', [wallet]],
        ['no params', undefined]
    ])('refuses %s before the node sees it', async (_, params) => {
        const refused = await (await checked(testRpcServices({ nodeUrl: node.url })).proxy(owner)).handle(
            call('chain_entries', params)
        );

        expect(refused).toMatchObject({ id: 1, error: { code: BAD_RPC_PARAMS_ERROR_CODE } });
        expect(node.calls).toEqual([]);
    });

    describe('answered from several node calls', () => {
        const answered = tableRpc({
            chain_pages: checkedMethod({
                access: 'authenticated',
                params: z.strictObject({ from: z.number() }),
                answer: async ({ from }, caller, ask) => {
                    const first = await ask({ from });
                    if (!('result' in first)) {
                        return first;
                    }
                    const second = await ask({ from: from + 1 });
                    return 'result' in second
                        ? { result: { pages: [first.result, second.result], seenBy: await caller.wallets() } }
                        : second;
                }
            })
        });

        it("asks the node under the method's own name as often as the entry needs", async () => {
            const served = await (await answered(testRpcServices({ nodeUrl: node.url })).proxy(owner)).handle(
                call('chain_pages', { from: 1 })
            );

            expect(served).toEqual({
                jsonrpc: '2.0',
                id: 1,
                result: { pages: ['from the node', 'from the node'], seenBy: [wallet] }
            });
            expect(node.calls).toEqual([
                { id: 1, method: 'chain_pages', params: { from: 1 } },
                { id: 1, method: 'chain_pages', params: { from: 2 } }
            ]);
        });

        it("passes the node's error on as the answer", async () => {
            const failing = await fakeNode(() => ({ error: { code: -32600, message: 'out of range' } }));
            onTestFinished(() => failing.close());

            const served = await (await answered(testRpcServices({ nodeUrl: failing.url })).proxy(owner)).handle(
                call('chain_pages', { from: 1 })
            );

            expect(served).toEqual({
                jsonrpc: '2.0',
                id: 1,
                error: { code: -32600, message: 'out of range' }
            });
            expect(failing.calls).toHaveLength(1);
        });

        it('asks an anonymous caller to sign in before it asks the node', async () => {
            const refused = await (await answered(testRpcServices({ nodeUrl: node.url })).proxy(anonymous)).handle(
                call('chain_pages', { from: 1 })
            );

            expect(refused).toMatchObject({ id: 1, error: { code: UNAUTHORIZED_ERROR_CODE } });
            expect(node.calls).toEqual([]);
        });
    });
});

describe('tableRpc transactions', () => {
    const wallet = '0x00000000000000000000000000000000000000aa';
    const elsewhere = '0x00000000000000000000000000000000000000bb';
    const target = '0x00000000000000000000000000000000000000cc';
    const owner = requestBy(
        new AuthData({
            user: { id: 'user-3', roles: [], wallets: [{ walletAddress: wallet }] } as never,
            targetType: 'user',
            expiresAt: new Date(),
            authMethod: 'session'
        })
    );
    const decided: unknown[] = [];
    const methodAuthService = {
        checkActionForUser: async (request: { action: string }) => {
            decided.push(request);
            return request.action === 'allowed'
                ? { authorized: true, ruleId: 'rule.public.allow' }
                : { authorized: false, ruleId: 'permission.missing' };
        }
    } as never;
    // The params stand for the transaction, read here as the actions it does.
    const submit = tableRpc({
        chain_submit: checkedMethod({
            access: 'authenticated',
            params: z.strictObject({ actions: z.array(z.custom<TransactionAction>()).optional() }),
            actions: ({ actions }) => actions
        })
    });
    const proxy = (caller: RpcTransportRequest) =>
        submit(testRpcServices({ nodeUrl: node.url, methodAuthService })).proxy(caller);
    const sender = (actor: string): TransactionAction => ({ kind: 'sender', actor });
    const callOf = (action: string): TransactionAction => ({
        kind: 'call',
        actor: wallet,
        target,
        action,
        payload: 'AAAA',
        access: 'write'
    });

    afterEach(() => {
        decided.length = 0;
    });

    it('forwards a transaction the caller may do all of, asking the rules about each call', async () => {
        const served = await (await proxy(owner)).handle(
            call('chain_submit', { actions: [sender(wallet), callOf('allowed')] })
        );

        expect(served).toEqual({ jsonrpc: '2.0', id: 1, result: 'from the node' });
        expect(decided).toEqual([
            {
                actor: wallet,
                target,
                action: 'allowed',
                payload: 'AAAA',
                accessTypeCheck: 'write',
                rpcMethod: 'chain_submit',
                user: expect.objectContaining({ id: 'user-3' })
            }
        ]);
        expect(node.calls).toHaveLength(1);
    });

    it.each([
        ['a call the rules refuse', [callOf('refused'), sender(wallet)]],
        ["a sender that is not the caller's wallet", [callOf('allowed'), sender(elsewhere)]]
    ])('refuses the whole transaction for %s, before the node sees it', async (_, actions) => {
        const refused = await (await proxy(owner)).handle(call('chain_submit', { actions }));

        expect(refused).toMatchObject({ id: 1, error: { code: FORBIDDEN_ERROR_CODE } });
        expect(node.calls).toEqual([]);
    });

    it.each([
        ['the chain cannot read', {}],
        ['that does nothing', { actions: [] }]
    ])('refuses a transaction %s', async (_, params) => {
        const refused = await (await proxy(owner)).handle(call('chain_submit', params));

        expect(refused).toMatchObject({
            id: 1,
            error: { code: BAD_RPC_PARAMS_ERROR_CODE, message: 'Unsupported transaction' }
        });
        expect(node.calls).toEqual([]);
    });

    it('asks an anonymous caller to sign in before it reads the transaction', async () => {
        const refused = await (await proxy(anonymous)).handle(call('chain_submit', { actions: [sender(wallet)] }));

        expect(refused).toMatchObject({ id: 1, error: { code: UNAUTHORIZED_ERROR_CODE } });
        expect(node.calls).toEqual([]);
    });
});
