import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { EVM_CALL_PARAMS } from '#chains/evm/rpc/index';
import { BAD_RPC_PARAMS_ERROR_CODE, INTERNAL_RPC_ERROR } from '#rpc/constants';
import { RpcCallHandler } from '#rpc/rpc-service';
import { TestExternalRpc } from '#test/rpc/test-external-rpc';
import { TestRpcAuthorizer } from '#test/rpc/test-rpc-authorizer';
import type { AuthorizedRpcContext } from './contexts';
import { eth_getBlockByNumber } from './methods/handlers/eth_getBlock';
import { eth_getBlockReceipts } from './methods/handlers/eth_getBlockReceipts';
import { eth_getLogs } from './methods/handlers/eth_getLogs';
import { eth_getTransactionByHash } from './methods/handlers/eth_getTransactionByHash';
import { eth_getTransactionReceipt } from './methods/handlers/eth_getTransactionReceipt';
import { TargetRpcCallError } from './target-rpc';

function makeContext(): AuthorizedRpcContext {
    return {
        callParams: EVM_CALL_PARAMS,
        targetRpc: {} as never,
        bundlerRpc: null,
        logger: pino({ level: 'silent' }),
        authorizer: {} as never,
        policyEnabled: false,
        deployment: null
    };
}

function jsonRpcRequest(method: string, params: unknown[], id: number | string = 1) {
    return { jsonrpc: '2.0' as const, id, method, params };
}

describe('RpcCallHandler upstream node errors', () => {
    const reqId = 'someid';
    const txHash = '0x4294364950d5b9c9045e4d4ad103ac496b3138d0edca78980b52ee2bbb6ae9bb';

    function setup(err: Error) {
        const targetRpc = new TestExternalRpc();
        targetRpc.registerSendError(reqId, err);
        const context = { ...makeContext(), targetRpc, authorizer: new TestRpcAuthorizer() };
        const rpc = new RpcCallHandler(
            [
                eth_getTransactionReceipt,
                eth_getTransactionByHash,
                eth_getBlockReceipts,
                eth_getLogs,
                eth_getBlockByNumber
            ],
            context
        );
        return { context, rpc };
    }

    function nodeError(method: string) {
        return new TargetRpcCallError(method, BAD_RPC_PARAMS_ERROR_CODE, 'invalid argument', { field: 'hash' });
    }

    it.each([
        ['eth_getTransactionReceipt', [txHash]],
        ['eth_getTransactionByHash', [txHash]],
        ['eth_getBlockReceipts', ['0x1d1551']]
    ])('passes the node envelope through on %s', async (method, params) => {
        const { context, rpc } = setup(nodeError(method));
        const error = vi.spyOn(context.logger, 'error');
        const debug = vi.spyOn(context.logger, 'debug');

        const result = await rpc.handle(jsonRpcRequest(method, params, reqId));

        expect(result).toEqual({
            jsonrpc: '2.0',
            id: reqId,
            error: { code: BAD_RPC_PARAMS_ERROR_CODE, message: 'invalid argument', data: { field: 'hash' } }
        });
        expect(error).toHaveBeenCalled();
        expect(debug).not.toHaveBeenCalled();
    });

    it('masks the node envelope on eth_getLogs', async () => {
        const { context, rpc } = setup(nodeError('eth_getLogs'));
        const error = vi.spyOn(context.logger, 'error');

        const result = await rpc.handle(jsonRpcRequest('eth_getLogs', [{ fromBlock: '0x1', toBlock: '0x100' }], reqId));

        expect(result).toEqual({
            jsonrpc: '2.0',
            id: reqId,
            error: { code: INTERNAL_RPC_ERROR, message: 'Internal error' }
        });
        expect(error).toHaveBeenCalled();
    });

    const logsQuery = [{ fromBlock: '0x1', toBlock: '0x100000' }];

    it.each([
        'query exceeds max block range 100000',
        'block not found',
        'block `0xffffffff` not found',
        'block `hash 0x4294364950d5b9c9045e4d4ad103ac496b3138d0edca78980b52ee2bbb6ae9bb` not found',
        'Invalid params',
        'log filter exceeds the limit of 1000 addresses or topics per position'
    ])('passes "%s" through on eth_getLogs without data', async (message) => {
        const { rpc } = setup(
            new TargetRpcCallError('eth_getLogs', BAD_RPC_PARAMS_ERROR_CODE, message, 'invalid type: string "x"')
        );

        const result = await rpc.handle(jsonRpcRequest('eth_getLogs', logsQuery, reqId));

        expect(result).toEqual({ jsonrpc: '2.0', id: reqId, error: { code: BAD_RPC_PARAMS_ERROR_CODE, message } });
    });

    it('passes an unknown block through on a block read', async () => {
        const { rpc } = setup(
            new TargetRpcCallError('eth_getBlockByNumber', BAD_RPC_PARAMS_ERROR_CODE, 'block `0xffffffff` not found')
        );

        const result = await rpc.handle(jsonRpcRequest('eth_getBlockByNumber', ['0xffffffff', false], reqId));

        expect(result).toEqual({
            jsonrpc: '2.0',
            id: reqId,
            error: { code: BAD_RPC_PARAMS_ERROR_CODE, message: 'block `0xffffffff` not found' }
        });
    });

    it('replaces the unfiltered result count and retry range of a max-results error', async () => {
        const { rpc } = setup(
            new TargetRpcCallError(
                'eth_getLogs',
                BAD_RPC_PARAMS_ERROR_CODE,
                'query exceeds max results 10000, retry with the range 1-4321'
            )
        );

        const result = await rpc.handle(jsonRpcRequest('eth_getLogs', logsQuery, reqId));

        expect(result).toEqual({
            jsonrpc: '2.0',
            id: reqId,
            error: {
                code: BAD_RPC_PARAMS_ERROR_CODE,
                message: 'query returned too many results, narrow the block range'
            }
        });
        expect(JSON.stringify(result)).not.toMatch(/10000|4321/);
    });

    it.each([
        [BAD_RPC_PARAMS_ERROR_CODE, 'insufficient funds for gas * price + value: have 5 want 7'],
        [BAD_RPC_PARAMS_ERROR_CODE, 'block not found for 0x36615cf349d7f6344891b1e7ca7c72883f5dc049'],
        [
            BAD_RPC_PARAMS_ERROR_CODE,
            'query exceeds max block range 100000, account 0x36615cf349d7f6344891b1e7ca7c72883f5dc049'
        ],
        [BAD_RPC_PARAMS_ERROR_CODE, 'block `0x36615cf349d7f6344891b1e7ca7c72883f5dc049` not found'],
        [INTERNAL_RPC_ERROR, 'block not found'],
        [INTERNAL_RPC_ERROR, 'block 7 not found']
    ])('masks %i "%s" as an internal error', async (code, message) => {
        const { rpc } = setup(new TargetRpcCallError('eth_getLogs', code, message));

        const result = await rpc.handle(jsonRpcRequest('eth_getLogs', logsQuery, reqId));

        expect(result).toEqual({
            jsonrpc: '2.0',
            id: reqId,
            error: { code: INTERNAL_RPC_ERROR, message: 'Internal error' }
        });
    });

    it('still returns -32603 when the transport fails', async () => {
        const { rpc } = setup(new Error('error calling target rpc: "eth_getTransactionReceipt"'));

        const result = await rpc.handle(jsonRpcRequest('eth_getTransactionReceipt', [txHash], reqId));

        expect(result).toEqual({
            jsonrpc: '2.0',
            id: reqId,
            error: { code: INTERNAL_RPC_ERROR, message: 'Internal error' }
        });
    });
});
