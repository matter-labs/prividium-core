import { setTimeout as sleep } from 'node:timers/promises';
import { type Hex, numberToHex } from 'viem';
import { z } from 'zod/v4';
import { ZERO_LOGS_BLOOM } from '#chains/evm/rpc/constants';
import type { AuthorizedRpcContext } from '#chains/evm/rpc/contexts';
import {
    filterTransactionAndReceipt,
    participantAddresses
} from '#chains/evm/rpc/methods/generic-handlers/filter-associated-transactions';
import type { JsonRpcResponse } from '#rpc/json-rpc';
import { response } from '#rpc/json-rpc';
import type { MethodHandler } from '#rpc/rpc-service';
import { waitForAll } from '#rpc/wait-for-all';
import { blockTagSchema } from '#utils/schemas/block-tag';
import { hexSchema } from '#utils/schemas/hex-schema';
import { BlockReceiptsSchema, type GetBlockReceiptsResponse } from './eth_getBlockReceipts';
import { TransactionSchema } from './eth_getTransactionByHash';

const responseSchema = z.looseObject({
    number: hexSchema,
    transactions: z.array(z.union([hexSchema, TransactionSchema]))
});

const fullBlockSchema = z.looseObject({
    number: hexSchema,
    transactions: z.array(TransactionSchema)
});

// The receipts may come from a different upstream node than the block, one that has not applied it yet.
const BLOCK_RECEIPTS_RETRY_DELAYS_MS = [50, 100, 200, 400];

async function fetchBlockReceipts(
    id: string | number,
    context: AuthorizedRpcContext,
    blockNumber: Hex
): Promise<GetBlockReceiptsResponse> {
    for (const [attempt, delayMs] of [0, ...BLOCK_RECEIPTS_RETRY_DELAYS_MS].entries()) {
        if (delayMs > 0) {
            await sleep(delayMs);
        }
        const receipts = await context.targetRpc.send(
            `${id}_getBlockReceipts`,
            'eth_getBlockReceipts',
            [blockNumber],
            BlockReceiptsSchema.nullable()
        );
        if (receipts !== null) {
            if (attempt > 0) {
                context.logger.warn({ blockNumber, attempt }, 'block receipts available after retry');
            }
            return receipts;
        }
    }

    throw new Error(`Inconsistency: receipts for block ${blockNumber} still missing after retries`);
}

async function fetchBlockAndFilterTransactions(
    id: string | number,
    context: AuthorizedRpcContext,
    block: z.infer<typeof responseSchema>
): Promise<z.infer<typeof responseSchema>> {
    const { authorizer } = context;
    const receipts = await fetchBlockReceipts(id, context, block.number);

    const receiptsMap: Record<GetBlockReceiptsResponse[number]['transactionHash'], GetBlockReceiptsResponse[number]> =
        {};
    for (const receipt of receipts) {
        receiptsMap[receipt.transactionHash] = receipt;
    }

    const associatedAddresses = await authorizer.visibleAddressesAmong(participantAddresses(receipts));

    const filtered = await Promise.all(
        block.transactions.map((tx) =>
            filterTransactionAndReceipt(
                receiptsMap[typeof tx === 'string' ? tx : tx.hash]!,
                tx,
                associatedAddresses,
                authorizer
            )
        )
    ).then((res) => res.filter((a) => a.keep).map((a) => a.transaction));

    return {
        ...block,
        logsBloom: ZERO_LOGS_BLOOM,
        transactions: filtered
    };
}

const filterBlock = async (context: AuthorizedRpcContext, method: string, params: unknown[], id: number | string) => {
    await context.authorizer.assertCanFilterTransactions();

    const [hasFullRead, hasRpcMethodPermission, block] = await waitForAll([
        context.authorizer.hasFullReadAccess(),
        context.authorizer.hasRpcMethodPermission(method),
        context.targetRpc.send(id, method, params, responseSchema.nullable())
    ]);

    if (hasFullRead || hasRpcMethodPermission) {
        return response({ id, result: block });
    }

    if (block === null) {
        return response({ id, result: null });
    }

    const result = await fetchBlockAndFilterTransactions(id, context, block);

    return response({ id, result });
};

const blockByNumberParamsSchema = z.tuple([blockTagSchema, z.boolean()]);
const blockByHashParamsSchema = z.tuple([hexSchema, z.boolean()]);
const blockTransactionCountByNumberParamsSchema = z.tuple([blockTagSchema]);
const blockTransactionCountByHashParamsSchema = z.tuple([hexSchema]);

const filterPendingBlock = async (
    context: AuthorizedRpcContext,
    method: string,
    rpcArgs: z.infer<typeof blockByNumberParamsSchema>,
    id: number | string
) => {
    const [blockTag, fullTxs] = rpcArgs;

    await context.authorizer.assertCanFilterTransactions();

    const [hasFullRead, hasRpcMethodPermission, block] = await waitForAll([
        context.authorizer.hasFullReadAccess(),
        context.authorizer.hasRpcMethodPermission(method),
        context.targetRpc.send(id, method, [blockTag, true], fullBlockSchema.nullable())
    ]);

    if (block === null) {
        return response({ id, result: null });
    }

    if (hasFullRead || hasRpcMethodPermission) {
        const result = {
            ...block,
            transactions: fullTxs ? block.transactions : block.transactions.map((tx) => tx.hash)
        };
        return response({ id, result });
    }

    const addresses = await context.authorizer.visibleAddressesAmong(participantAddresses(block.transactions));
    const filtered = block.transactions.filter((tx) => {
        return addresses.has(tx.from) || !!(tx.to && addresses.has(tx.to));
    });

    const result = {
        ...block,
        logsBloom: ZERO_LOGS_BLOOM,
        transactions: fullTxs ? filtered : filtered.map((tx) => tx.hash)
    };

    return response({ id, result });
};

export const eth_getBlockByNumber: MethodHandler<AuthorizedRpcContext, typeof blockByNumberParamsSchema> = {
    name: 'eth_getBlockByNumber',
    paramsSchema: blockByNumberParamsSchema,
    async handle(context, method, params, id) {
        const [blockIdentifier] = params;

        if (blockIdentifier === 'pending') {
            return filterPendingBlock(context, method, params, id);
        }

        return filterBlock(context, method, params, id);
    }
};

export const eth_getBlockByHash: MethodHandler<AuthorizedRpcContext, typeof blockByHashParamsSchema> = {
    name: 'eth_getBlockByHash',
    paramsSchema: blockByHashParamsSchema,
    handle: filterBlock
};

export const eth_getBlockTransactionCountByNumber: MethodHandler<
    AuthorizedRpcContext,
    typeof blockTransactionCountByNumberParamsSchema
> = {
    name: 'eth_getBlockTransactionCountByNumber',
    paramsSchema: blockTransactionCountByNumberParamsSchema,
    async handle(
        context: AuthorizedRpcContext,
        _method: string,
        params: unknown[],
        id: number | string
    ): Promise<JsonRpcResponse> {
        await context.authorizer.assertCanFilterTransactions();

        const [hasFullRead, block] = await waitForAll([
            context.authorizer.hasFullReadAccess(),
            context.targetRpc.send(
                `${id}_getBlockByNumber`,
                'eth_getBlockByNumber',
                [params[0], true],
                fullBlockSchema.nullable()
            )
        ]);

        if (block === null) {
            return response({ id, result: null });
        }

        if (hasFullRead) {
            return response({ id, result: numberToHex(block.transactions.length) });
        }

        if (params[0] === 'pending') {
            const addresses = await context.authorizer.visibleAddressesAmong(participantAddresses(block.transactions));
            return response({
                id,
                result: numberToHex(
                    block.transactions.filter((tx) => addresses.has(tx.from) || (tx.to && addresses.has(tx.to))).length
                )
            });
        }

        const filteredBlock = await fetchBlockAndFilterTransactions(id, context, block);
        return response({
            id,
            result: numberToHex(filteredBlock.transactions.length)
        });
    }
};

export const eth_getBlockTransactionCountByHash: MethodHandler<
    AuthorizedRpcContext,
    typeof blockTransactionCountByHashParamsSchema
> = {
    name: 'eth_getBlockTransactionCountByHash',
    paramsSchema: blockTransactionCountByHashParamsSchema,
    async handle(
        context: AuthorizedRpcContext,
        _method: string,
        params: unknown[],
        id: number | string
    ): Promise<JsonRpcResponse> {
        await context.authorizer.assertCanFilterTransactions();

        const [hasFullRead, block] = await waitForAll([
            context.authorizer.hasFullReadAccess(),
            context.targetRpc.send(
                `${id}_getBlockByHash`,
                'eth_getBlockByHash',
                [params[0], false],
                responseSchema.nullable()
            )
        ]);

        if (block === null) {
            return response({ id, result: null });
        }

        if (hasFullRead) {
            return response({ id, result: numberToHex(block.transactions.length) });
        }

        const result = await fetchBlockAndFilterTransactions(id, context, block);
        return response({ id, result: numberToHex(result.transactions.length) });
    }
};
