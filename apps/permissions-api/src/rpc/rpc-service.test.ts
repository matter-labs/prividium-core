import pino from 'pino';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { z } from 'zod/v4';
import type { AuthorizedRpcContext } from '#chains/evm/rpc/contexts';
import { fullAccessHandlers, watchdogHandlers } from '#chains/evm/rpc/handler-sets';
import { createWatchdogRpcMethodList } from '#chains/evm/rpc/methods/watchdog-rpc-method-list';
import { WATCHDOG_GRANT } from '#chains/evm/watchdog-grant';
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
import { forbiddenMethod } from './generic-handlers/forbidden-method';
import {
    invalidRequest,
    MAX_RPC_BATCH_SIZE,
    MAX_RPC_METHOD_NAME_LENGTH,
    MAX_RPC_REQUEST_ID_LENGTH,
    rpcParamsSchema
} from './json-rpc';
import { type AnyParams, anyParams } from './params-schemas';
import { type MethodHandler, RpcCallHandler, type RpcContext } from './rpc-service';

function makeContext(): AuthorizedRpcContext {
    return {
        callParams: rpcParamsSchema,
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

describe('RpcCallHandler params by name or none', () => {
    const call = (method: string, params: unknown) => ({
        jsonrpc: '2.0',
        id: 1,
        method,
        ...(params === undefined ? {} : { params })
    });

    it.each([
        ['none', undefined],
        ['by name', { a: 1 }]
    ])('answers an unregistered method as not found when its params came %s', async (_, params) => {
        const rpc = new RpcCallHandler([], makeContext());

        expect(await rpc.handle(call('does_not_exist', params))).toMatchObject({
            error: { code: METHOD_NOT_FOUND_ERROR_CODE }
        });
    });

    it.each([
        ['none', undefined],
        ['by name', { a: 1 }]
    ])('refuses a forbidden method when its params came %s', async (_, params) => {
        const rpc = new RpcCallHandler([forbiddenMethod('debug_traceCall')], makeContext());

        expect(await rpc.handle(call('debug_traceCall', params))).toMatchObject({
            error: { code: FORBIDDEN_ERROR_CODE }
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

describe('RpcCallHandler unexpected errors', () => {
    const failing: MethodHandler<RpcContext, AnyParams> = {
        name: 'eth_getLogs',
        paramsSchema: anyParams,
        handle: () => Promise.reject(new Error('the node refused the query'))
    };

    function handlerWith(targetRpc: RpcContext['targetRpc']) {
        return new RpcCallHandler([failing], {
            callParams: rpcParamsSchema,
            targetRpc,
            logger: pino({ level: 'silent' })
        });
    }

    it("answers with the node client's public error when it has one", async () => {
        const publicError = vi.fn().mockReturnValue({ code: BAD_RPC_PARAMS_ERROR_CODE, message: 'block not found' });
        const rpc = handlerWith({ delegate: vi.fn(), publicError });

        const result = await rpc.handle(jsonRpcRequest('eth_getLogs', [], 3));

        expect(result).toEqual({
            jsonrpc: '2.0',
            id: 3,
            error: { code: BAD_RPC_PARAMS_ERROR_CODE, message: 'block not found' }
        });
        expect(publicError).toHaveBeenCalledWith(new Error('the node refused the query'));
    });

    it.each([
        ['has no public error for it', { delegate: vi.fn(), publicError: () => undefined }],
        ['cannot tell', { delegate: vi.fn() }]
    ])('masks the error when the node client %s', async (_, targetRpc) => {
        const result = await handlerWith(targetRpc).handle(jsonRpcRequest('eth_getLogs', [], 4));

        expect(result).toEqual({
            jsonrpc: '2.0',
            id: 4,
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
        const rpc = fullAccessHandlers(context);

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
        const rpc = fullAccessHandlers(context);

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

        expect(await rpc.handle(jsonRpcRequest(oversizedName, []))).toEqual(invalidRequest(1));
        expect(await rpc.handle(jsonRpcRequest('open_method', [], oversizedId))).toEqual(invalidRequest(null));
        expect(handle).not.toHaveBeenCalled();
    });
});

describe('watchdogHandlers', () => {
    const stranger = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

    it('answers exactly the methods in the watchdog grant', () => {
        const names = createWatchdogRpcMethodList([]).map((handler) => handler.name);

        expect(names.sort()).toEqual([...WATCHDOG_GRANT.rpcMethods].sort());
    });

    it('refuses any other method', async () => {
        const rpc = watchdogHandlers(makeContext(), []);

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
        const rpc = watchdogHandlers({ ...makeContext(), authorizer: { checkAddressOwnership } as never }, []);

        expect(await rpc.handle(jsonRpcRequest('eth_sendRawTransaction', [raw]))).toMatchObject({
            error: { code: FORBIDDEN_ERROR_CODE }
        });
        expect(checkAddressOwnership).toHaveBeenCalledWith(stranger);
    });
});
