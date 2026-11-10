import type { RpcObserver } from '@repo/api-kit';
import type { ZodType, z } from 'zod/v4';
import type { PinoLogger } from '#utils/logger';
import { jsonRpcOperationCounter, jsonRpcOperationDuration } from '#utils/metrics';
import { INTERNAL_RPC_ERROR } from './constants';
import { FilteredReadRpcError, ForbiddenRpcError, InvalidRpcRequest, RpcException, WrongArguments } from './errors';
import { methodNotFound } from './generic-handlers/method-not-found';
import {
    assertBatchWithinLimit,
    errorResponse,
    invalidRequestFor,
    type JsonRpcParams,
    type JsonRpcResponse,
    rpcRequestSchemaOf
} from './json-rpc';
import type { NodeRpc } from './node-rpc';
import { waitForAll } from './wait-for-all';

type RpcRequestSchema = ReturnType<typeof rpcRequestSchemaOf<ZodType<JsonRpcParams>>>;

// A handler is built per HTTP request; building its zod schema each time costs far more than parsing with it.
const requestSchemas = new WeakMap<ZodType<JsonRpcParams>, RpcRequestSchema>();

function requestSchemaFor(params: ZodType<JsonRpcParams>): RpcRequestSchema {
    let schema = requestSchemas.get(params);
    if (schema === undefined) {
        schema = rpcRequestSchemaOf(params);
        requestSchemas.set(params, schema);
    }
    return schema;
}

export type RpcContext = {
    maxBatchSize?: number;
    callParams: ZodType<JsonRpcParams>;
    targetRpc: NodeRpc;
    logger: PinoLogger;
    /** A feature's per-request observer; absent when no feature asked to watch this request. */
    rpcObserver?: RpcObserver;
};

export interface MethodHandler<Ctx, TSchema extends z.ZodType> {
    name: string;
    paramsSchema: TSchema;
    handle(context: Ctx, method: string, params: z.infer<TSchema>, id: number | string): Promise<JsonRpcResponse>;
}

export class RpcCallHandler<Ctx extends RpcContext> {
    private handlers: Map<string, MethodHandler<Ctx, z.ZodType>>;
    private defaultHandler: MethodHandler<Ctx, z.ZodType>;
    private context: Ctx;
    private requestSchema: RpcRequestSchema;

    constructor(
        handlers: MethodHandler<Ctx, z.ZodType>[],
        context: Ctx,
        defaultHandler: MethodHandler<Ctx, z.ZodType> = methodNotFound('unknown')
    ) {
        this.context = context;
        this.requestSchema = requestSchemaFor(context.callParams);
        this.handlers = new Map(handlers.map((handler) => [handler.name, handler]));
        this.defaultHandler = defaultHandler;
    }

    async handle(rawBody: unknown): Promise<JsonRpcResponse | JsonRpcResponse[]> {
        // Batch request: array of requests
        if (Array.isArray(rawBody)) {
            if (rawBody.length === 0) {
                throw new InvalidRpcRequest();
            }
            assertBatchWithinLimit(rawBody, this.context.maxBatchSize);
            const responses = await waitForAll(rawBody.map(async (item) => this.handleSingleRequest(item)));
            await this.context.rpcObserver?.flush();
            return responses;
        }

        // Single request
        const response = await this.handleSingleRequest(rawBody);
        await this.context.rpcObserver?.flush();
        return response;
    }

    private async handleSingleRequest(request: unknown): Promise<JsonRpcResponse> {
        const startedAt = Date.now();
        const parsed = this.requestSchema.safeParse(request);
        const method = this.meteredMethodName(parsed.data?.method);
        try {
            const response = await this.respond(request, parsed);
            observeOperation(method, 'error' in response ? response.error.code : 0, startedAt);
            return response;
        } catch (e) {
            observeOperation(method, e instanceof RpcException ? e.code : INTERNAL_RPC_ERROR, startedAt);
            throw e;
        }
    }

    private async respond(
        request: unknown,
        parsed: z.ZodSafeParseResult<z.infer<RpcRequestSchema>>
    ): Promise<JsonRpcResponse> {
        this.context.logger.info({
            message: `rpc call started`,
            rpcReqId: parsed.data?.id,
            method: parsed.data?.method
        });

        if (parsed.error) {
            this.context.logger.debug(parsed.error, 'invalid request');
            return invalidRequestFor(request);
        }

        const { method, params, id } = parsed.data;
        // A call gets its params as sent; records show absent ones as an empty list.
        const recordedParams = params ?? [];
        try {
            return await this.tryCall(method, params, id);
        } catch (e) {
            if (e instanceof RpcException) {
                if (e instanceof ForbiddenRpcError) {
                    // permission denial; the caller must pre-bind actor + correlation context on this logger
                    this.context.logger.warn(
                        {
                            event: 'rpc.permission_denied',
                            method,
                            rpcReqId: id,
                            denialMessage: e.message,
                            reason: e.reason
                        },
                        'RPC permission denied'
                    );
                    if (this.context.rpcObserver) {
                        // The observer labels a metric by this name; keep it inside the registered set.
                        this.context.rpcObserver.recordDenial({
                            method: this.meteredMethodName(method),
                            params: recordedParams,
                            error: e
                        });
                    }
                } else if (e instanceof FilteredReadRpcError) {
                    this.context.logger.error({
                        err: e.cause,
                        message: 'Target RPC error in filtered read handler',
                        id,
                        params: recordedParams,
                        method
                    });
                } else {
                    this.context.logger.debug(e);
                }
                return errorResponse({
                    id: parsed.data.id,
                    error: {
                        message: e.message,
                        code: e.code,
                        data: e.data
                    }
                });
            }

            const nodeError = this.context.targetRpc.publicError?.(e);
            if (nodeError) {
                this.context.logger.debug(e);
                return errorResponse({ id, error: nodeError });
            }

            this.context.logger.error({
                err: e,
                message: 'Error in handler',
                id: parsed.data?.id,
                params: recordedParams,
                method: parsed.data?.method,
                cause: e instanceof Error ? e.cause : undefined
            });
            return errorResponse({
                id: parsed.data.id,
                error: {
                    code: INTERNAL_RPC_ERROR,
                    message: 'Internal error'
                }
            });
        } finally {
            this.context.logger.info({
                message: 'rpc call finished',
                rpcReqId: parsed.data?.id,
                method: parsed.data?.method
            });
        }
    }

    // Only a registered name may become a metric label: any other value is client-chosen and
    // would pin a new series for the life of the process.
    private meteredMethodName(method: string | undefined): string {
        return method !== undefined && this.handlers.has(method) ? method : 'unknown';
    }

    private async tryCall(method: string, params: unknown, id: number | string) {
        const handler = this.handlers.get(method) ?? this.defaultHandler;

        const validated = handler.paramsSchema.safeParse(params);
        if (!validated.success) {
            throw new WrongArguments();
        }

        return handler.handle(this.context, method, validated.data, id);
    }
}

function observeOperation(method: string, statusCode: number, startedAt: number): void {
    const labels = { method, status_code: statusCode };
    jsonRpcOperationCounter.inc(labels);
    jsonRpcOperationDuration.observe(labels, (Date.now() - startedAt) / 1000);
}
