import { z } from 'zod/v4';
import { MAX_RPC_BATCH_SIZE } from './json-rpc';

export const MAX_RPC_CONCURRENT_ITEMS_PER_ACTOR = 20;
export const MAX_RPC_CONCURRENT_ITEMS = 1000;
export const RPC_RESERVED_CONCURRENT_TRUSTED = 100;

const positiveInteger = z.number().int().positive();
export const rpcLimitsConfigSchema = z
    .object({
        maxBatchSize: positiveInteger.default(MAX_RPC_BATCH_SIZE),
        maxConcurrentPerActor: positiveInteger.default(MAX_RPC_CONCURRENT_ITEMS_PER_ACTOR),
        maxConcurrentTotal: positiveInteger.default(MAX_RPC_CONCURRENT_ITEMS),
        reservedConcurrentTrusted: z.number().int().nonnegative().default(RPC_RESERVED_CONCURRENT_TRUSTED)
    })
    .superRefine((limits, ctx) => {
        if (limits.maxBatchSize > limits.maxConcurrentPerActor) {
            ctx.addIssue({
                code: 'custom',
                path: ['maxBatchSize'],
                message: 'RPC_MAX_BATCH_SIZE must not exceed RPC_MAX_CONCURRENT_PER_ACTOR'
            });
        }
        if (limits.maxConcurrentPerActor > limits.maxConcurrentTotal) {
            ctx.addIssue({
                code: 'custom',
                path: ['maxConcurrentPerActor'],
                message: 'RPC_MAX_CONCURRENT_PER_ACTOR must not exceed RPC_MAX_CONCURRENT_TOTAL'
            });
        }
        if (limits.maxBatchSize > limits.maxConcurrentTotal - limits.reservedConcurrentTrusted) {
            ctx.addIssue({
                code: 'custom',
                path: ['reservedConcurrentTrusted'],
                message:
                    'RPC_MAX_CONCURRENT_TOTAL minus RPC_RESERVED_CONCURRENT_TRUSTED must accommodate RPC_MAX_BATCH_SIZE'
            });
        }
    });

export type RpcLimitsConfig = z.infer<typeof rpcLimitsConfigSchema>;
