import pino from 'pino';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { WATCHDOG_GRANT } from '#permissions/watchdog-grant';
import { TestExternalRpc } from '#test/rpc/test-external-rpc';
import { TestRpcAuthorizer } from '#test/rpc/test-rpc-authorizer';
import { jsonRpcOperationCounter } from '#utils/metrics';
import { hexSchema } from '#utils/schemas/hex-schema';
import {
    BAD_RPC_PARAMS_ERROR_CODE,
    FORBIDDEN_ERROR_CODE,
    INTERNAL_RPC_ERROR,
    METHOD_NOT_FOUND_ERROR_CODE
} from './constants';
import { ForbiddenRpcError, InvalidRpcRequest, WrongArguments } from './errors';
import { MAX_RPC_BATCH_SIZE, MAX_RPC_METHOD_NAME_LENGTH, MAX_RPC_REQUEST_ID_LENGTH } from './json-rpc';
import { eth_getBlockByNumber } from './methods/handlers/eth_getBlock';
import { eth_getBlockReceipts } from './methods/handlers/eth_getBlockReceipts';
import { eth_getLogs } from './methods/handlers/eth_getLogs';
import { eth_getTransactionByHash } from './methods/handlers/eth_getTransactionByHash';
import { eth_getTransactionReceipt } from './methods/handlers/eth_getTransactionReceipt';
import { createWatchdogRpcMethodList } from './methods/watchdog-rpc-method-list';
import { type AnyParams, anyParams } from './params-schemas';
import { type AuthorizedRpcContext, type MethodHandler, RpcCallHandler } from './rpc-service';
import { TargetRpcCallError } from './target-rpc';

function makeContext(): AuthorizedRpcContext {
    return {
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

describe('RpcCallHandler paramsSchema validation', () => {
    const strictSchema = z.tuple([hexSchema], z.unknown());

    it('returns -32602 when params fail schema validation', async () => {
        const handle = vi.fn();
        const handler: MethodHandler<AuthorizedRpcContext, typeof strictSchema> = {
            name: 'test_method',
            paramsSchema: strictSchema,
            handle
        };

        const rpc = new RpcCallHandler([handler], makeContext());
        const result = await rpc.handle(jsonRpcRequest('test_method', [null]));

        expect(handle).not.toHaveBeenCalled();
        expect(result).toMatchObject({
            error: { code: BAD_RPC_PARAMS_ERROR_CODE }
        });
    });

    it('calls handle with validated params on valid input', async () => {
        const handle = vi.fn().mockResolvedValue({ jsonrpc: '2.0', id: 1, result: 'ok' });
        const handler: MethodHandler<AuthorizedRpcContext, typeof strictSchema> = {
            name: 'test_method',
            paramsSchema: strictSchema,
            handle
        };
        expectTypeOf<Parameters<typeof handler.handle>[2]>().toEqualTypeOf<z.infer<typeof strictSchema>>();

        const rpc = new RpcCallHandler([handler], makeContext());
        const result = await rpc.handle(jsonRpcRequest('test_method', ['0xabc']));

        expect(handle).toHaveBeenCalledOnce();
        expect(result).toMatchObject({ result: 'ok' });
    });

    it('accepts any params with anyParams schema', async () => {
        const handle = vi.fn().mockResolvedValue({ jsonrpc: '2.0', id: 1, result: 'ok' });
        const handler: MethodHandler<AuthorizedRpcContext, AnyParams> = {
            name: 'open_method',
            paramsSchema: anyParams,
            handle
        };
        expectTypeOf<Parameters<typeof handler.handle>[2]>().toEqualTypeOf<unknown[]>();

        const rpc = new RpcCallHandler([handler], makeContext());
        const result = await rpc.handle(jsonRpcRequest('open_method', [null, 123, 'anything']));

        expect(handle).toHaveBeenCalledOnce();
        expect(result).toMatchObject({ result: 'ok' });
    });
});

describe('RpcCallHandler batch size cap', () => {
    function echoHandler(handle = vi.fn().mockResolvedValue({ jsonrpc: '2.0', id: 1, result: 'ok' })) {
        return {
            handler: { name: 'open_method', paramsSchema: anyParams, handle } as MethodHandler<
                AuthorizedRpcContext,
                AnyParams
            >,
            handle
        };
    }

    it('dispatches a batch at the MAX_RPC_BATCH_SIZE limit', async () => {
        const { handler, handle } = echoHandler();
        const rpc = new RpcCallHandler([handler], makeContext());

        const batch = Array.from({ length: MAX_RPC_BATCH_SIZE }, (_, i) => jsonRpcRequest('open_method', [], i));
        const result = await rpc.handle(batch);

        expect(Array.isArray(result)).toBe(true);
        expect(handle).toHaveBeenCalledTimes(MAX_RPC_BATCH_SIZE);
    });

    it('rejects an over-limit batch before invoking any handler', async () => {
        const { handler, handle } = echoHandler();
        const rpc = new RpcCallHandler([handler], makeContext());

        const batch = Array.from({ length: MAX_RPC_BATCH_SIZE + 1 }, (_, i) => jsonRpcRequest('open_method', [], i));

        await expect(rpc.handle(batch)).rejects.toBeInstanceOf(InvalidRpcRequest);
        expect(handle).not.toHaveBeenCalled();
    });
});

describe('RpcCallHandler default handler', () => {
    it('returns -32601 method not found for unregistered methods', async () => {
        const rpc = new RpcCallHandler([], makeContext());
        const result = await rpc.handle(jsonRpcRequest('does_not_exist', []));

        expect(result).toMatchObject({
            error: {
                code: METHOD_NOT_FOUND_ERROR_CODE,
                message: 'Method does_not_exist not found'
            }
        });
    });
});

describe('RpcCallHandler permission-denial logging', () => {
    function forbiddenHandler(): MethodHandler<AuthorizedRpcContext, AnyParams> {
        return {
            name: 'eth_call',
            paramsSchema: anyParams,
            handle: () => {
                throw new ForbiddenRpcError(undefined, 'Permission check for method call returned false', {
                    from: '0xabc',
                    to: '0xdef',
                    data: '0x100'
                });
            }
        };
    }

    it('emits a structured warn (not debug) when a handler throws ForbiddenRpcError', async () => {
        const context = makeContext();
        const warn = vi.spyOn(context.logger, 'warn');
        const debug = vi.spyOn(context.logger, 'debug');

        const rpc = new RpcCallHandler([forbiddenHandler()], context);
        const result = await rpc.handle(jsonRpcRequest('eth_call', [{}], 7));

        // Still returns the JSON-RPC forbidden error to the caller.
        expect(result).toMatchObject({ id: 7, error: { code: FORBIDDEN_ERROR_CODE } });

        expect(warn).toHaveBeenCalledWith(
            expect.objectContaining({
                event: 'rpc.permission_denied',
                method: 'eth_call',
                rpcReqId: 7,
                reason: 'Permission check for method call returned false'
            }),
            expect.any(String)
        );
        // The denial must not be downgraded to debug.
        expect(debug).not.toHaveBeenCalled();
    });

    it('logs the human-readable cause when a denial sets only `message` (reason defaults to "unknown")', async () => {
        const context = makeContext();
        const warn = vi.spyOn(context.logger, 'warn');

        // Common construction `new ForbiddenRpcError('…')`: cause in `message`, `reason` defaults to 'unknown'.
        const handler: MethodHandler<AuthorizedRpcContext, AnyParams> = {
            name: 'eth_sendRawTransaction',
            paramsSchema: anyParams,
            handle: () => {
                throw new ForbiddenRpcError('Transaction not authorized');
            }
        };

        const rpc = new RpcCallHandler([handler], context);
        await rpc.handle(jsonRpcRequest('eth_sendRawTransaction', [{}], 9));

        expect(warn).toHaveBeenCalledWith(
            expect.objectContaining({
                event: 'rpc.permission_denied',
                denialMessage: 'Transaction not authorized'
            }),
            expect.any(String)
        );
    });

    it('keeps non-forbidden RpcExceptions at debug level', async () => {
        const context = makeContext();
        const warn = vi.spyOn(context.logger, 'warn');
        const debug = vi.spyOn(context.logger, 'debug');

        const handler: MethodHandler<AuthorizedRpcContext, AnyParams> = {
            name: 'eth_call',
            paramsSchema: anyParams,
            handle: () => {
                throw new WrongArguments('bad');
            }
        };

        const rpc = new RpcCallHandler([handler], context);
        await rpc.handle(jsonRpcRequest('eth_call', [{}], 8));

        expect(debug).toHaveBeenCalled();
        expect(warn).not.toHaveBeenCalled();
    });
});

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

describe('RpcCallHandler per-operation metrics', () => {
    async function operationsCounted(method: string, statusCode: number): Promise<number> {
        const { values } = await jsonRpcOperationCounter.get();
        return values
            .filter((value) => value.labels.method === method && value.labels.status_code === statusCode)
            .reduce((total, value) => total + value.value, 0);
    }

    it('counts each operation of a batch with its own JSON-RPC code, unregistered names as `unknown`', async () => {
        const handler: MethodHandler<AuthorizedRpcContext, AnyParams> = {
            name: 'open_method',
            paramsSchema: anyParams,
            handle: async (_context, _method, _params, id) => ({ jsonrpc: '2.0', id, result: 'ok' })
        };
        const context = { ...makeContext(), targetRpc: new TestExternalRpc(), authorizer: new TestRpcAuthorizer() };
        const rpc = new RpcCallHandler([handler], context);

        const successBefore = await operationsCounted('open_method', 0);
        const notFoundBefore = await operationsCounted('unknown', METHOD_NOT_FOUND_ERROR_CODE);

        await rpc.handle([jsonRpcRequest('open_method', [], 1), jsonRpcRequest('does_not_exist', [], 2)]);

        expect(await operationsCounted('open_method', 0)).toBe(successBefore + 1);
        expect(await operationsCounted('unknown', METHOD_NOT_FOUND_ERROR_CODE)).toBe(notFoundBefore + 1);
    });
});

describe('RpcCallHandler metric label cardinality', () => {
    async function methodLabels(): Promise<Set<string>> {
        const { values } = await jsonRpcOperationCounter.get();
        return new Set(values.map((value) => String(value.labels.method)));
    }

    async function unknownNotFoundCounted(): Promise<number> {
        const { values } = await jsonRpcOperationCounter.get();
        return values
            .filter(
                (value) => value.labels.method === 'unknown' && value.labels.status_code === METHOD_NOT_FOUND_ERROR_CODE
            )
            .reduce((total, value) => total + value.value, 0);
    }

    it('reports every unregistered method name as `unknown`', async () => {
        const rpc = new RpcCallHandler([], makeContext());
        const labelsBefore = await methodLabels();
        const unknownBefore = await unknownNotFoundCounted();
        const names = Array.from({ length: 50 }, (_, i) => `made_up_${i}_${Date.now()}`);

        for (let offset = 0; offset < names.length; offset += MAX_RPC_BATCH_SIZE) {
            await rpc.handle(
                names.slice(offset, offset + MAX_RPC_BATCH_SIZE).map((method, i) => jsonRpcRequest(method, [], i))
            );
        }

        const added = [...(await methodLabels())].filter((label) => !labelsBefore.has(label));
        expect(added.filter((label) => label !== 'unknown')).toEqual([]);
        expect(await unknownNotFoundCounted()).toBe(unknownBefore + names.length);
    });

    it('forwards an unregistered method for full sequencer access under the `unknown` upstream label', async () => {
        const delegate = vi.fn().mockResolvedValue({ jsonrpc: '2.0', id: 1, result: '0x1' });
        const context = {
            ...makeContext(),
            targetRpc: { delegate } as never,
            authorizer: { hasFullSequencerAccess: async () => true } as never
        };
        const rpc = RpcCallHandler.forFullAccess(context);

        await rpc.handle(jsonRpcRequest('made_up_method', ['0x1']));

        expect(delegate).toHaveBeenCalledWith(1, 'made_up_method', ['0x1'], 'unknown');
    });

    it('reports a denial from the full-access passthrough as `unknown`, not as the client name', async () => {
        const recordDenial = vi.fn();
        const context = {
            ...makeContext(),
            targetRpc: { delegate: vi.fn() } as never,
            authorizer: { hasFullSequencerAccess: async () => false } as never,
            rpcObserver: { recordDenial, flush: async () => {} } as never
        };
        const rpc = RpcCallHandler.forFullAccess(context);

        const result = await rpc.handle(jsonRpcRequest('made_up_method', []));

        expect(result).toMatchObject({ error: { code: FORBIDDEN_ERROR_CODE } });
        expect(recordDenial).toHaveBeenCalledWith(expect.objectContaining({ method: 'unknown' }));
    });

    it('treats prototype member names as unregistered methods', async () => {
        const rpc = new RpcCallHandler([], makeContext());

        for (const method of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf']) {
            const result = await rpc.handle(jsonRpcRequest(method, []));
            expect(result).toMatchObject({ error: { code: METHOD_NOT_FOUND_ERROR_CODE } });
        }
    });

    it('rejects an oversized method name or request id before dispatch', async () => {
        const handle = vi.fn();
        const handler: MethodHandler<AuthorizedRpcContext, AnyParams> = {
            name: 'open_method',
            paramsSchema: anyParams,
            handle
        };
        const rpc = new RpcCallHandler([handler], makeContext());
        const oversizedName = 'x'.repeat(MAX_RPC_METHOD_NAME_LENGTH + 1);
        const oversizedId = 'x'.repeat(MAX_RPC_REQUEST_ID_LENGTH + 1);

        await expect(rpc.handle(jsonRpcRequest(oversizedName, []))).rejects.toBeInstanceOf(InvalidRpcRequest);
        await expect(rpc.handle(jsonRpcRequest('open_method', [], oversizedId))).rejects.toBeInstanceOf(
            InvalidRpcRequest
        );
        expect(handle).not.toHaveBeenCalled();
    });
});

describe('RpcCallHandler.forWatchdog', () => {
    const stranger = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

    it('answers exactly the methods in the watchdog grant', () => {
        const names = createWatchdogRpcMethodList([]).map((handler) => handler.name);

        expect(names.sort()).toEqual([...WATCHDOG_GRANT.rpcMethods].sort());
    });

    it('refuses any other method', async () => {
        const rpc = RpcCallHandler.forWatchdog(makeContext(), []);

        expect(await rpc.handle(jsonRpcRequest('eth_feeHistory', []))).toMatchObject({
            error: { code: FORBIDDEN_ERROR_CODE }
        });
    });

    it('refuses to send value to a wallet that is not its own', async () => {
        const raw = await privateKeyToAccount(generatePrivateKey()).signTransaction({
            to: stranger,
            value: 1n,
            chainId: 1,
            nonce: 0,
            gas: 21_000n,
            maxFeePerGas: 1n,
            maxPriorityFeePerGas: 1n
        });
        const checkAddressOwnership = vi.fn().mockResolvedValue(false);
        const rpc = RpcCallHandler.forWatchdog(
            { ...makeContext(), authorizer: { checkAddressOwnership } as never },
            []
        );

        expect(await rpc.handle(jsonRpcRequest('eth_sendRawTransaction', [raw]))).toMatchObject({
            error: { code: FORBIDDEN_ERROR_CODE }
        });
        expect(checkAddressOwnership).toHaveBeenCalledWith(stranger);
    });
});
