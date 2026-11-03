import { beforeAll, describe, expect, it } from 'vitest';
import * as z from 'zod/v4';
import type { AddressCodec } from '../../chain/chain';
import { selectChain } from '../../chain/selected-chain';
import { chainAction } from '../custom-types';

const upperName = z
    .string()
    .regex(/^[a-z]+$/i)
    .transform((action) => action.toUpperCase());

const unused = (): never => {
    throw new Error('not used by the column');
};

describe('chainActionColumn', () => {
    beforeAll(() => {
        selectChain({
            id: 'test',
            addresses: {} as AddressCodec,
            contracts: {
                actions: {
                    schema: upperName,
                    pattern: /^[A-Z]+$/,
                    toBytes: (action) => Buffer.from(upperName.parse(action)),
                    fromBytes: (bytes) => Buffer.from(bytes).toString().toUpperCase()
                },
                entrySchema: z.unknown(),
                parse: unused,
                parseSignature: unused,
                operation: unused
            },
            capabilities: { walletSignIn: false, faucet: false, sequencerCallbacks: false, disclosureMethods: false },
            systemContracts: []
        });
    });

    it('stores the bytes the codec produces', () => {
        expect(chainAction.toDriver('pay')).toEqual(Buffer.from('PAY'));
    });

    it('reads the bytes back in the canonical form', () => {
        expect(chainAction.fromDriver(Buffer.from('pay'))).toBe('PAY');
    });

    it('refuses a value that is not an action on the chain', () => {
        expect(() => chainAction.toDriver('not an action')).toThrow(z.ZodError);
    });
});
