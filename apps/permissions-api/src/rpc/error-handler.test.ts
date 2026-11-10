import * as Sentry from '@sentry/node';
import Fastify from 'fastify';
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyServer } from '#build-app';
import { EVM_CALL_PARAMS } from '#chains/evm/rpc/index';
import { rpcTransport } from '#routes/rpc-transport';
import { RateLimitError, UnauthorizedError } from '#utils/error-types';
import { INTERNAL_RPC_ERROR, INVALID_REQUEST_ERROR_CODE, PARSE_ERROR_CODE, UNAUTHORIZED_ERROR_CODE } from './constants';
import { rpcRequestSchemaOf } from './json-rpc';

const captureException = vi.fn(() => 'test-event');

const request = { jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] };

function buildApp() {
    const logs: { level: number }[] = [];
    const app = Fastify({
        loggerInstance: pino({ level: 'debug' }, { write: (line: string) => logs.push(JSON.parse(line)) })
    }).withTypeProvider<ZodTypeProvider>();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    const authenticate = vi.fn(async () => {});
    const execute = vi.fn(async () => ({ jsonrpc: '2.0' as const, id: 1, result: '0x1' }));
    app.register(async (scope: FastifyServer) => {
        rpcTransport(scope, {
            path: '/rpc/wallet/:token',
            role: 'wallet',
            cors: false,
            preHandler: authenticate,
            callParams: EVM_CALL_PARAMS,
            schema: { body: rpcRequestSchemaOf(EVM_CALL_PARAMS) },
            execute
        });
    });
    return { app, logs, authenticate, execute };
}

describe('RPC client errors', () => {
    beforeEach(() => {
        captureException.mockClear();
        vi.spyOn(Sentry.getCurrentScope(), 'captureException').mockImplementation(captureException);
    });
    afterEach(() => vi.restoreAllMocks());

    it.each([
        ['empty JSON', '', 'application/json', PARSE_ERROR_CODE],
        ['invalid JSON', '{', 'application/json', PARSE_ERROR_CODE],
        ['oversized body', 'x'.repeat(1024 * 1024 + 1), 'application/json', INVALID_REQUEST_ERROR_CODE],
        ['unsupported media type', '<request/>', 'application/xml', INVALID_REQUEST_ERROR_CODE],
        ['wallet batch', JSON.stringify([request]), 'application/json', INVALID_REQUEST_ERROR_CODE]
    ])('rejects %s without reporting a server error', async (_name, payload, contentType, code) => {
        const { app, logs, authenticate, execute } = buildApp();
        try {
            const response = await app.inject({
                method: 'POST',
                url: '/rpc/wallet/invalid-token',
                headers: { 'content-type': contentType },
                payload
            });

            expect(response.statusCode).toBe(200);
            expect(response.json()).toMatchObject({ id: null, error: { code } });
            expect(authenticate).not.toHaveBeenCalled();
            expect(execute).not.toHaveBeenCalled();
            expect(logs.filter((log) => log.level >= 50)).toEqual([]);
            expect(captureException).not.toHaveBeenCalled();
        } finally {
            await app.close();
        }
    });

    it.each([
        [new UnauthorizedError('Invalid token'), 200, UNAUTHORIZED_ERROR_CODE],
        [new RateLimitError('Too many requests'), 429, 'RATE_LIMIT_ERROR']
    ])('preserves the response for %s', async (error, statusCode, code) => {
        const { app, authenticate } = buildApp();
        authenticate.mockRejectedValue(error);
        try {
            const response = await app.inject({ method: 'POST', url: '/rpc/wallet/token', payload: request });
            expect(response.statusCode).toBe(statusCode);
            expect(response.json().error.code).toBe(code);
            expect(captureException).not.toHaveBeenCalled();
        } finally {
            await app.close();
        }
    });

    it.each([
        new Error('Unexpected failure'),
        new Fastify.errorCodes.FST_ERR_REP_INVALID_PAYLOAD_TYPE('object')
    ])('still reports server failure %s', async (error) => {
        const { app, logs, execute } = buildApp();
        execute.mockRejectedValue(error);
        try {
            const response = await app.inject({ method: 'POST', url: '/rpc/wallet/token', payload: request });
            expect(response.json()).toMatchObject({ id: 1, error: { code: INTERNAL_RPC_ERROR } });
            expect(logs.some((log) => log.level >= 50)).toBe(true);
            expect(captureException).toHaveBeenCalledWith(error, expect.any(Object));
        } finally {
            await app.close();
        }
    });
});
