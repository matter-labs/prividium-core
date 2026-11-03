import { z } from 'zod/v4';
import type { AuthorizedRpcContext } from '#chains/evm/rpc/contexts';
import { ForbiddenRpcError } from '#rpc/errors';
import type { JsonRpcResponse } from '#rpc/json-rpc';
import type { MethodHandler } from '#rpc/rpc-service';
import { userOperationSchema } from '#utils/schemas/user-operation';
import { isBundlerContext } from './utils/is-bundler-context';
import { validateUserOpPermissions } from './utils/validate-user-op';

const paramsSchema = z.tuple([userOperationSchema], z.unknown());

/** `[userOp, entryPoint, stateOverrides]`: the bundler applies an override in its own simulation. */
const STATE_OVERRIDE_ARG_POSITION = 2;

export const eth_estimateUserOperationGas: MethodHandler<AuthorizedRpcContext, typeof paramsSchema> = {
    name: 'eth_estimateUserOperationGas',
    paramsSchema,
    async handle(context, method, params, id): Promise<JsonRpcResponse> {
        // 0. Ensure bundler is enabled
        isBundlerContext(context);

        // 1. Refuse state overrides, as eth_call does: replaced code could read any storage slot
        if (params.length > STATE_OVERRIDE_ARG_POSITION) {
            throw new ForbiddenRpcError('state overrides are not supported');
        }

        // 2. Extract validated UserOp
        const [userOp] = params;

        // 3. Validate UserOp callData against sender's permissions
        // The sender address must be linked to the authenticated user's account
        const validationResult = await validateUserOpPermissions(context, userOp, method);
        if (!validationResult.authorized) {
            throw new ForbiddenRpcError(validationResult.error);
        }

        // 4. Forward to bundler for gas estimation
        return context.bundlerRpc.delegate(id, method, params);
    }
};
