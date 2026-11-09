import type { TransactionAction } from '@repo/api-kit';
import { describe, expect, it } from 'vitest';
import type { Repositories } from '#db/index';
import { AuthData } from '#middleware/auth-data';
import type { MethodAuthorizer } from '#services/authorization-service';
import { SessionRpcCaller } from './rpc-caller';

const wallet = '0x00000000000000000000000000000000000000aa';
const elsewhere = '0x00000000000000000000000000000000000000bb';
const transfer: TransactionAction = {
    kind: 'call',
    actor: wallet,
    target: '0x00000000000000000000000000000000000000cc',
    action: 'transfer',
    payload: 'AAAA',
    access: 'write'
};
const holder = { id: 'user-1', roles: [], wallets: [{ walletAddress: wallet }] };

const userAuth = new AuthData({
    user: holder as never,
    targetType: 'user',
    expiresAt: new Date(),
    authMethod: 'session'
});
const tenantAuth = new AuthData({
    tenant: { id: 'tenant-1' } as never,
    targetType: 'tenant',
    expiresAt: new Date(),
    authMethod: 'session'
});
const appAuth = (systemPermissions: string[]) =>
    new AuthData({
        m2mApp: {
            id: 'app-1',
            ownerOrganizationId: null,
            roles: [{ organizationId: null, systemPermissions }]
        } as never,
        targetType: 'm2m_app',
        expiresAt: new Date(),
        authMethod: 'api_key'
    });

function callerFor(auth: AuthData, appUser?: typeof holder) {
    const decided: unknown[] = [];
    const methodAuthService = {
        checkActionForUser: async (request: object) => {
            decided.push(request);
            return { authorized: true };
        },
        checkActionForTenant: async (tenantId: string, request: object) => {
            decided.push({ tenantId, ...request });
            return { authorized: true };
        }
    } as unknown as MethodAuthorizer;
    const repos = {
        m2mApps: {
            findUserByAddressForApp: async (_: string, address: string) => (address === wallet ? appUser : undefined)
        }
    } as unknown as Repositories;
    return { caller: new SessionRpcCaller(auth, repos, methodAuthService), decided };
}

describe('SessionRpcCaller.checkAction', () => {
    it("takes a sender that is one of the caller's wallets and refuses any other", async () => {
        const { caller } = callerFor(userAuth);

        expect(await caller.checkAction({ kind: 'sender', actor: wallet }, 'chain_submit')).toEqual({
            authorized: true
        });
        expect(await caller.checkAction({ kind: 'sender', actor: elsewhere }, 'chain_submit')).toEqual({
            authorized: false,
            ruleId: 'wallet.not_owned_by_user',
            reason: 'sender is not a wallet of the caller'
        });
    });

    it.each([
        ['a user', userAuth, { user: holder }],
        ['a tenant', tenantAuth, { tenantId: 'tenant-1' }],
        ['an app, as the user of its organizations who holds the wallet', appAuth(['org_rpc_access']), { user: holder }]
    ])('asks the rules about the call of %s', async (_, auth, decidedFor) => {
        const { caller, decided } = callerFor(auth, holder);

        expect(await caller.checkAction(transfer, 'chain_submit')).toEqual({ authorized: true });
        expect(decided).toEqual([
            expect.objectContaining({ ...decidedFor, actor: wallet, action: 'transfer', rpcMethod: 'chain_submit' })
        ]);
    });

    it.each([
        ['without RPC access', ['contract_deployment'], wallet, 'm2m.rpc_access_missing'],
        ['for a wallet no user of its organizations holds', ['org_rpc_access'], elsewhere, 'm2m.user_not_found']
    ])("refuses an app's call %s, before the rules", async (_, systemPermissions, actor, ruleId) => {
        const { caller, decided } = callerFor(appAuth(systemPermissions), holder);

        expect(await caller.checkAction({ ...transfer, actor }, 'chain_submit')).toEqual({ authorized: false, ruleId });
        expect(decided).toEqual([]);
    });
});

describe('SessionRpcCaller.wallets', () => {
    function callerLooking(lookups: Array<() => Promise<string[]>>) {
        const looked = { count: 0 };
        const repos = {
            tenants: {
                allAssociatedWallets: () => {
                    looked.count += 1;
                    return lookups.shift()?.() ?? Promise.resolve([]);
                }
            }
        } as unknown as Repositories;
        return { caller: new SessionRpcCaller(tenantAuth, repos, {} as MethodAuthorizer), looked };
    }

    it('shares one lookup among the calls of a batch', async () => {
        const { caller, looked } = callerLooking([() => Promise.resolve([wallet])]);

        expect(await Promise.all([caller.wallets(), caller.wallets()])).toEqual([[wallet], [wallet]]);
        expect(looked.count).toBe(1);
    });

    it('looks the wallets up again after a failed lookup', async () => {
        const { caller, looked } = callerLooking([
            () => Promise.reject(new Error('database down')),
            () => Promise.resolve([wallet])
        ]);

        await expect(caller.wallets()).rejects.toThrow('database down');
        expect(await caller.wallets()).toEqual([wallet]);
        expect(looked.count).toBe(2);
    });
});
