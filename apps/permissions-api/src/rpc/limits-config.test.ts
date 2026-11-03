import { describe, expect, it } from 'vitest';
import { rpcLimitsConfigSchema } from './limits-config';

describe('RPC limits configuration', () => {
    it('keeps conservative defaults', () => {
        expect(rpcLimitsConfigSchema.parse({})).toEqual({
            maxBatchSize: 20,
            maxConcurrentPerActor: 20,
            maxConcurrentTotal: 1000,
            reservedConcurrentTrusted: 100
        });
    });
    it.each([
        { maxBatchSize: 0 },
        { maxBatchSize: 1.5 },
        { maxBatchSize: 100 },
        { maxConcurrentPerActor: 0 },
        { maxConcurrentPerActor: 1001 },
        { maxConcurrentTotal: 0 },
        { maxConcurrentTotal: Infinity },
        { reservedConcurrentTrusted: -1 },
        { reservedConcurrentTrusted: 981 },
        { reservedConcurrentTrusted: 1000 }
    ])('rejects invalid or impossible configuration %j', (limits) => {
        expect(rpcLimitsConfigSchema.safeParse(limits).success).toBe(false);
    });
    it('allows an operator to disable the reservation explicitly', () => {
        expect(rpcLimitsConfigSchema.parse({ reservedConcurrentTrusted: 0 }).reservedConcurrentTrusted).toBe(0);
    });
});
