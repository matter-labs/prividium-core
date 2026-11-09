import * as z from 'zod/v4';
import type { JsonRpcParams } from '../rpc-observer';
import type { Chain, ChainAction, ChainAddress } from './chain';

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

export interface RpcCaller {
    ensureUserExists(): Promise<void>;
    hasFullReadAccess(): Promise<boolean>;
    // The wallets whose data the caller may read: a tenant or app reads its users'.
    wallets(): Promise<readonly ChainAddress[]>;
}

export type TransactionAction =
    // The account that sends the transaction and pays its fee: it must be the caller's.
    | { readonly kind: 'sender'; readonly actor: ChainAddress }
    // The actor must be the caller's and the target's rule for `action` decides; its argument checks read `payload`.
    | {
          readonly kind: 'call';
          readonly actor: ChainAddress;
          readonly target: ChainAddress;
          readonly action: ChainAction;
          readonly payload: unknown;
          readonly access: 'read' | 'write';
      };

export interface RpcLog {
    warn(obj: unknown, msg?: string): void;
}

// The node's answer to one call: its result, or its error as a forwarded call would pass it on.
export type NodeAnswer =
    | { readonly result: JSONLike }
    | { readonly error: { readonly code: number; readonly message: string; readonly data?: unknown } };

// Calls the node with the entry's method.
export type AskNode = (params: JsonRpcParams) => Promise<NodeAnswer>;

type SentParams = JsonRpcParams | undefined;

type ParamsCheck<P extends SentParams> =
    | {
          // The params by exact name, unknown keys refused: the core forwards what they parse, and a node may read a
          // name the check never saw, such as one in other case.
          params: z.ZodType<P>;
          // Refuses the whole call, before the node sees it, unless it resolves true.
          allows?: (params: P, caller: RpcCaller) => Promise<boolean>;
          // What the call does; the core forwards it only when there is an action and the caller may do every one.
          actions?: (params: P) => readonly TransactionAction[] | undefined;
          // Answers in place of one forwarded call, asking the node as often as the caller's view needs.
          answer?: (params: P, caller: RpcCaller, node: AskNode, log: RpcLog) => Promise<NodeAnswer>;
      }
    | { params?: undefined; allows?: undefined; actions?: undefined; answer?: undefined };

export type RpcMethodEntry<P extends SentParams> = ParamsCheck<P> & {
    access: Exclude<RpcMethodAccess, 'refused'>;
    // What the caller sees of the result.
    result?: (result: JSONLike, caller: RpcCaller, log: RpcLog) => JSONLike | Promise<JSONLike>;
};

const CHECKED: unique symbol = Symbol('checked RPC method');

// The hooks are methods so one table holds entries whose params differ; only `checkedMethod` makes one, and it checks
// each hook against the entry's schema.
export type CheckedRpcMethod = {
    readonly [CHECKED]: true;
    readonly access: Exclude<RpcMethodAccess, 'refused'>;
    readonly params?: z.ZodType<SentParams>;
    allows?(params: SentParams, caller: RpcCaller): Promise<boolean>;
    actions?(params: SentParams): readonly TransactionAction[] | undefined;
    answer?(params: SentParams, caller: RpcCaller, node: AskNode, log: RpcLog): Promise<NodeAnswer>;
    result?(result: JSONLike, caller: RpcCaller, log: RpcLog): JSONLike | Promise<JSONLike>;
};

export function checkedMethod<P extends SentParams>(entry: RpcMethodEntry<P>): CheckedRpcMethod {
    return { ...entry, [CHECKED]: true };
}

export type RpcMethodTable = Readonly<Record<string, RpcMethodAccess | CheckedRpcMethod>>;

// The core serves the table's methods and checks each one's access before an entry's hooks run.
export interface TableChain extends Chain {
    readonly rpc: RpcMethodTable;
}
