import type { preHandlerHookHandler } from 'fastify';
import type { ZodType } from 'zod/v4';
import type { FastifyServer } from '#build-app';
import type { RpcRequestHandler } from '#rpc/chain-rpc';
import { rpcMetrics } from './rpc-metrics';
import { type RpcTransportRequest, rpcTransport } from './rpc-transport';

export type RegularRpcRoutesOptions = {
    maxBatchSize?: number;
    preHandler: preHandlerHookHandler | [preHandlerHookHandler, ...preHandlerHookHandler[]];
    handlersFor: (request: RpcTransportRequest) => Promise<RpcRequestHandler>;
    methodNames: ReadonlySet<string>;
    callParams: ZodType;
};

export function regularRpcRoutes(app: FastifyServer, options: RegularRpcRoutesOptions): void {
    rpcMetrics(app, options.methodNames);
    app.register(rpcTransport, {
        path: '/',
        role: 'rpc',
        maxBatchSize: options.maxBatchSize,
        preHandler: options.preHandler,
        allowApplicationSession: true,
        allowRpcSession: true,
        cors: {
            origin: '*',
            allowedHeaders: ['Content-Type', 'Authorization'],
            credentials: true
        },
        callParams: options.callParams,
        execute: async (request) => (await options.handlersFor(request)).handle(request.body)
    });
}
