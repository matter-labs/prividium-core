import type { JsonRpcResponse } from '#rpc/json-rpc';
import { anyParams, type ParamsSchema } from '#rpc/params-schemas';
import type { MethodHandler, RpcContext } from '#rpc/rpc-service';

/**
 *  Allows a method to be exposed to the public (does not require a valid auth token);
 */
export function openToPublic(
    name: string,
    paramsSchema: ParamsSchema = anyParams
): MethodHandler<RpcContext, ParamsSchema> {
    return {
        name,
        paramsSchema,
        async handle(context, method, params, id): Promise<JsonRpcResponse> {
            return context.targetRpc.delegate(id, method, params);
        }
    };
}
