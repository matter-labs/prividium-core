import type { JsonRpcResponse } from '#rpc/json-rpc';
import { anyParams, type ParamsSchema } from '#rpc/params-schemas';
import type { CallerRpcContext } from '#rpc/rpc-caller';
import type { MethodHandler } from '#rpc/rpc-service';

/**
 * Unrestricted methods can be called for any user with a valid Prividium™ account with
 * no restriction over the parameters or the response.
 */
export function unrestricted(
    name: string,
    paramsSchema: ParamsSchema = anyParams
): MethodHandler<CallerRpcContext, ParamsSchema> {
    return {
        name,
        paramsSchema,
        async handle(context, method, params, id): Promise<JsonRpcResponse> {
            await context.authorizer.ensureUserExists();

            return context.targetRpc.delegate(id, method, params);
        }
    };
}
