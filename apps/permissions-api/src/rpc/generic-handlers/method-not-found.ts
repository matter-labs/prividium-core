import { RpcMethodNotFound } from '#rpc/errors';
import type { JsonRpcResponse } from '#rpc/json-rpc';
import { type IgnoredParams, ignoredParams } from '#rpc/params-schemas';
import type { MethodHandler, RpcContext } from '#rpc/rpc-service';

export function methodNotFound(name: string): MethodHandler<RpcContext, IgnoredParams> {
    return {
        name,
        paramsSchema: ignoredParams,
        async handle(
            _context: RpcContext,
            method: string,
            _params: unknown,
            _id: number | string
        ): Promise<JsonRpcResponse> {
            throw new RpcMethodNotFound(`Method ${method} not found`);
        }
    };
}
