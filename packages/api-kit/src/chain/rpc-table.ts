import * as z from 'zod/v4';
import type { Chain } from './chain';

const jsonSchema = z.union([
    z.record(
        z.string(),
        z.lazy((): z.ZodType => jsonSchema)
    ),
    z.string(),
    z.number(),
    z.null(),
    z.boolean(),
    z.array(z.lazy((): z.ZodType => jsonSchema))
]);

export type JSONLike = z.infer<typeof jsonSchema>;

export type RpcMethodAccess = 'public' | 'authenticated' | 'refused';

export type TrimmedRpcMethod = {
    access: Exclude<RpcMethodAccess, 'refused'>;
    result: (result: JSONLike) => JSONLike;
};

export type RpcMethodTable = Readonly<Record<string, RpcMethodAccess | TrimmedRpcMethod>>;

// The core serves a chain's node methods from its table: no handler of the module's own runs.
export interface TableChain extends Chain {
    readonly rpc: RpcMethodTable;
}
