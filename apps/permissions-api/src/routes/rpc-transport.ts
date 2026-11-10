import cors, { type FastifyCorsOptions } from '@fastify/cors';
import type { FastifyRequest, preHandlerHookHandler } from 'fastify';
import type { ZodType } from 'zod/v4';
import type { FastifyServer } from '#build-app';
import { rpcErrorHandler } from '#rpc/error-handler';
import { InvalidRpcRequest } from '#rpc/errors';
import {
    assertBatchWithinLimit,
    type JsonRpcResponse,
    requestIdOf,
    responseOrBatch,
    rpcRequestSchema,
    rpcRequestSchemaOf
} from '#rpc/json-rpc';
import type { PinoLogger } from '#utils/logger';

export type RpcTransportRequest = Omit<FastifyRequest, 'log'> & { log: PinoLogger };

type RpcTransportOptions = {
    maxBatchSize?: number;
    path: string;
    role: string;
    preHandler: preHandlerHookHandler | preHandlerHookHandler[];
    cors: FastifyCorsOptions | false;
    allowApplicationSession?: boolean;
    allowRpcSession?: boolean;
    callParams: ZodType;
    schema?: {
        params?: ZodType;
        body?: ZodType;
    };
    execute: (request: RpcTransportRequest) => Promise<JsonRpcResponse | JsonRpcResponse[]>;
};

declare module 'fastify' {
    interface FastifyReply {
        rpcRoute: string;
        rpcStatusCode: number;
        metricRpcHandlerRole: string;
    }
}

export function rpcTransport(app: FastifyServer, options: RpcTransportOptions): void {
    app.register(cors);
    app.setErrorHandler(rpcErrorHandler);
    app.decorateRequest('rpcRequestId', null);

    const single = rpcRequestSchemaOf(options.callParams);
    app.addHook('preValidation', async (request) => {
        request.setDecorator('rpcRequestId', Array.isArray(request.body) ? null : requestIdOf(request.body));
        assertBatchWithinLimit(request.body, options.maxBatchSize);
        if (options.schema?.body && !options.schema.body.safeParse(request.body).success) {
            throw new InvalidRpcRequest();
        }
        if (Array.isArray(request.body)) {
            if (request.body.length === 0) {
                throw new InvalidRpcRequest();
            }
            return;
        }
        const parsed = single.safeParse(request.body);
        if (!parsed.success) {
            throw new InvalidRpcRequest();
        }
    });

    app.post(
        options.path,
        {
            schema: { ...options.schema, response: { 200: responseOrBatch } },
            config: {
                cors: options.cors,
                allowApplicationSession: options.allowApplicationSession,
                allowRpcSession: options.allowRpcSession
            },
            preHandler: options.preHandler
        },
        async (request, reply) => {
            reply.rpcRoute = rpcRequestSchema.safeParse(request.body).data?.method ?? 'unknown';
            reply.metricRpcHandlerRole = options.role;

            const response = await options.execute(request);
            reply.rpcStatusCode = Array.isArray(response) ? getRpcErrorCode(response[0]) : getRpcErrorCode(response);
            return reply.header('content-type', 'application/json').send(response);
        }
    );
}

function getRpcErrorCode(response: JsonRpcResponse | undefined): number {
    if (response === undefined) return 0;
    return 'error' in response && response.error !== undefined ? response.error.code : 0;
}
