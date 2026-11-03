import type { AuthorizedRpcContext } from '#chains/evm/rpc/contexts';
import { ForbiddenRpcError, RpcMethodNotFound } from '#rpc/errors';
import type { JsonRpcResponse } from '#rpc/json-rpc';
import { type AnyParams, anyParams } from '#rpc/params-schemas';
import type { MethodHandler } from '#rpc/rpc-service';

export function requireFullSequencerAccess(
    name: string,
    rpc: 'targetRpc' | 'bundlerRpc' = 'targetRpc'
): MethodHandler<AuthorizedRpcContext, AnyParams> {
    return {
        name,
        paramsSchema: anyParams,
        async handle(
            context: AuthorizedRpcContext,
            method: string,
            params: unknown[],
            id: number | string
        ): Promise<JsonRpcResponse> {
            if (!(await context.authorizer.hasFullSequencerAccess())) {
                throw new ForbiddenRpcError(`Expected user to have full sequencer access but it didn't`);
            }

            const target = context[rpc];
            if (!target) {
                throw new RpcMethodNotFound(`${rpc} is not enabled`);
            }
            // The default handler forwards any name, so the metric label is this handler's own.
            return target.delegate(id, method, params, name);
        }
    };
}
