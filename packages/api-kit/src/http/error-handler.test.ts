import * as Sentry from '@sentry/node';
import { DrizzleQueryError } from 'drizzle-orm/errors';
import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import Fastify from 'fastify';
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import { DatabaseError } from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { PostgresError } from '../db/errors';
import { createErrorHandler } from './error-handler';

vi.mock('@sentry/node', () => ({ captureException: vi.fn(() => 'test-event') }));

const errorHandler = createErrorHandler({ serviceName: 'test-service' });

describe('errorHandler', () => {
    it.each([
        [PostgresError.UNIQUE_VIOLATION, 409, 'ENTITY_ALREADY_EXISTS', 'Entity already exists'],
        [PostgresError.FOREIGN_KEY_VIOLATION, 422, 'INVALID_ENTITY', 'Request violates entity constraints'],
        [PostgresError.CHECK_VIOLATION, 422, 'INVALID_ENTITY', 'Request violates entity constraints'],
        [PostgresError.INVALID_TEXT_REPRESENTATION, 422, 'INVALID_INPUT_ERROR', 'Invalid request value'],
        [PostgresError.NUMERIC_VALUE_OUT_OF_RANGE, 422, 'INVALID_INPUT_ERROR', 'Invalid request value'],
        [PostgresError.STRING_DATA_RIGHT_TRUNCATION, 422, 'INVALID_INPUT_ERROR', 'Invalid request value']
    ])('maps PostgreSQL error %s to a structured %s response', async (code, expectedStatus, expectedCode, message) => {
        const reply = createReply();

        await errorHandler(createDrizzlePostgresError(code), createRequest(), reply);

        expect(reply.status).toHaveBeenCalledWith(expectedStatus);
        expect(reply.send).toHaveBeenCalledWith({
            error: {
                code: expectedCode,
                message,
                issues: undefined
            }
        });
    });

    it('maps Drizzle no-values update errors to a structured 400 response', async () => {
        const reply = createReply();

        await errorHandler(new Error('No values to set') as FastifyError, createRequest(), reply);

        expect(reply.status).toHaveBeenCalledWith(400);
        expect(reply.send).toHaveBeenCalledWith({
            error: {
                code: 'INVALID_INPUT_ERROR',
                message: 'No fields to update',
                issues: undefined
            }
        });
    });
});

function createDrizzlePostgresError(code: string): FastifyError {
    const databaseError = new DatabaseError('postgres failed', 0, 'error');
    databaseError.code = code;

    return new DrizzleQueryError('select 1', [], databaseError) as unknown as FastifyError;
}

function createRequest(): FastifyRequest {
    return {
        raw: {
            url: '/test',
            method: 'POST'
        },
        log: {
            error: vi.fn()
        }
    } as unknown as FastifyRequest;
}

function createReply(): FastifyReply {
    const reply = {
        status: vi.fn(() => reply),
        send: vi.fn()
    };

    return reply as unknown as FastifyReply;
}

describe('HTTP client errors', () => {
    beforeEach(() => {
        vi.mocked(Sentry.captureException).mockClear();
    });
    afterEach(() => vi.restoreAllMocks());

    function buildApp() {
        const logs: { level: number }[] = [];
        const app = Fastify({
            logger: { level: 'debug', stream: { write: (line: string) => logs.push(JSON.parse(line)) } }
        }).withTypeProvider<ZodTypeProvider>();
        app.setValidatorCompiler(validatorCompiler);
        app.setSerializerCompiler(serializerCompiler);
        app.setErrorHandler(errorHandler);
        app.post('/test', { schema: { body: z.object({ name: z.string() }) } }, async () => ({ ok: true }));
        return { app, logs };
    }

    it.each([
        ['empty JSON', '', 'application/json', 400, 'FST_ERR_CTP_EMPTY_JSON_BODY'],
        ['invalid JSON', '{', 'application/json', 400, 'FST_ERR_CTP_INVALID_JSON_BODY'],
        ['oversized body', 'x'.repeat(1024 * 1024 + 1), 'application/json', 413, 'FST_ERR_CTP_BODY_TOO_LARGE'],
        ['unsupported media type', '<request/>', 'application/xml', 415, 'FST_ERR_CTP_INVALID_MEDIA_TYPE'],
        ['invalid schema', '{}', 'application/json', 400, 'VALIDATION_ERROR']
    ])('returns a client error for %s without reporting it', async (_name, payload, contentType, status, code) => {
        const { app, logs } = buildApp();
        try {
            const response = await app.inject({
                method: 'POST',
                url: '/test',
                headers: { 'content-type': contentType },
                payload
            });
            expect(response.statusCode).toBe(status);
            expect(response.json().error.code).toBe(code);
            expect(logs.filter((log) => log.level >= 50)).toEqual([]);
            expect(Sentry.captureException).not.toHaveBeenCalled();
        } finally {
            await app.close();
        }
    });

    it('still reports Fastify server errors', async () => {
        const { app, logs } = buildApp();
        app.get('/fastify-failure', async (_request, reply) => reply.type('text/plain').send({ invalid: true }));
        try {
            const response = await app.inject('/fastify-failure');
            expect(response.statusCode).toBe(500);
            expect(logs.some((log) => log.level >= 50)).toBe(true);
            expect(Sentry.captureException).toHaveBeenCalledWith(
                expect.objectContaining({ code: 'FST_ERR_REP_INVALID_PAYLOAD_TYPE', statusCode: 500 }),
                expect.any(Object)
            );
        } finally {
            await app.close();
        }
    });

    it.each(['unexpected', 'serialization'])('still reports %s server failures', async (failure) => {
        const { app, logs } = buildApp();
        app.get('/failure', { schema: { response: { 200: z.string() } } }, async () => {
            if (failure === 'unexpected') throw new Error('Unexpected failure');
            return 42 as unknown as string;
        });
        try {
            const response = await app.inject('/failure');
            expect(response.statusCode).toBe(500);
            expect(response.json().error.code).toBe('INTERNAL_SERVER_ERROR');
            expect(logs.some((log) => log.level >= 50)).toBe(true);
            expect(Sentry.captureException).toHaveBeenCalledOnce();
        } finally {
            await app.close();
        }
    });
});
