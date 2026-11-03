import type { Address } from 'viem';
import { z } from 'zod/v4';
import type { AuthorizedRpcContext } from '#chains/evm/rpc/contexts';
import { forwardFilteredReadNodeError } from '#chains/evm/rpc/filtered-read-error';
import { filterTransactionAndReceipt } from '#chains/evm/rpc/methods/generic-handlers/filter-associated-transactions';
import type { JsonRpcResponse } from '#rpc/json-rpc';
import { response } from '#rpc/json-rpc';
import { type AnyParams, anyParams } from '#rpc/params-schemas';
import type { MethodHandler } from '#rpc/rpc-service';
import { addressSchema } from '#utils/schemas/address';
import { hexSchema } from '#utils/schemas/hex-schema';

export const TransactionReceiptSchema = z
    .looseObject({
        transactionHash: hexSchema,
        from: addressSchema,
        to: addressSchema.nullable(),
        logs: z.array(
            z.looseObject({
                address: hexSchema,
                topics: z.array(hexSchema)
            })
        )
    })
    .nullable();

export type GetTransactionReceiptsResponse = z.infer<typeof TransactionReceiptSchema>;

export const eth_getTransactionReceipt: MethodHandler<AuthorizedRpcContext, AnyParams> = {
    name: 'eth_getTransactionReceipt',
    paramsSchema: anyParams,
    async handle(context, method, params, id): Promise<JsonRpcResponse> {
        const [hasFullRead, hasRpcMethodPermission, associatedAddresses] = await Promise.all([
            context.authorizer.hasFullReadAccess(),
            context.authorizer.hasRpcMethodPermission(method),
            context.authorizer.associatedAddresses()
        ]);
        const receipt = await forwardFilteredReadNodeError(() =>
            context.targetRpc.send(id, method, params, TransactionReceiptSchema)
        );

        const orgVisibleAddresses = [receipt?.to, receipt?.from].filter((a): a is Address => !!a);
        const visibleByOrgPermissions = await Promise.all(
            orgVisibleAddresses.map((a) =>
                context.authorizer.hasOrgVisibilityOver(a, true, ['rpc_read_eth_getTransactionReceipt'])
            )
        ).then((list) => list.some(Boolean));

        if (visibleByOrgPermissions) {
            return response({ id, result: receipt });
        }

        if (hasFullRead || hasRpcMethodPermission) {
            return response({ id, result: receipt });
        }

        if (!receipt) {
            return response({ id, result: null });
        }

        const isAssociated = await filterTransactionAndReceipt(receipt, null, associatedAddresses, context.authorizer);

        return response({ id, result: isAssociated.keep ? isAssociated.receipt : null });
    }
};
