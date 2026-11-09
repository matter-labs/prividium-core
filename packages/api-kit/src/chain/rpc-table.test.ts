import { describe, expect, it } from 'vitest';
import * as z from 'zod/v4';
import { checkedMethod, type RpcMethodTable } from './rpc-table';

const params = z.strictObject({ keys: z.array(z.string()) });

describe('checkedMethod', () => {
    it("checks each hook against the entry's schema", () => {
        checkedMethod({
            access: 'authenticated',
            // @ts-expect-error the hook reads an owner the schema never gives
            params,
            allows: async ({ owner }: { keys: string[]; owner: string }) => owner !== ''
        });
    });

    it('is the only way into a table', () => {
        const table: RpcMethodTable = {
            chain_entries: checkedMethod({
                access: 'authenticated',
                params,
                allows: async ({ keys }) => keys.length > 0
            }),
            // @ts-expect-error an entry needs checkedMethod
            chain_tip: { access: 'public', result: (result: unknown) => result }
        };

        expect(table.chain_entries).toMatchObject({ access: 'authenticated', params });
    });
});
