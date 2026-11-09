import { describe, expect, it } from 'vitest';
import type { Repositories } from '#db/index';
import { AuthData } from '#middleware/auth-data';
import { SessionRpcCaller } from './rpc-caller';

const wallet = '0x00000000000000000000000000000000000000aa';

const tenantAuth = new AuthData({
    tenant: { id: 'tenant-1' } as never,
    targetType: 'tenant',
    expiresAt: new Date(),
    authMethod: 'session'
});

describe('SessionRpcCaller.wallets', () => {
    it('looks the wallets up once for the calls of a batch, and again after a failed lookup', async () => {
        const lookups: Array<() => Promise<string[]>> = [
            () => Promise.reject(new Error('database down')),
            () => Promise.resolve([wallet])
        ];
        let looked = 0;
        const repos = {
            tenants: {
                allAssociatedWallets: () => {
                    looked += 1;
                    return lookups.shift()?.() ?? Promise.resolve([]);
                }
            }
        } as unknown as Repositories;
        const caller = new SessionRpcCaller(tenantAuth, repos);

        await expect(Promise.all([caller.wallets(), caller.wallets()])).rejects.toThrow('database down');
        expect(await Promise.all([caller.wallets(), caller.wallets()])).toEqual([[wallet], [wallet]]);
        expect(looked).toBe(2);
    });
});
