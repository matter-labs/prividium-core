import type { JSONLike, JsonRpcParams } from '@repo/api-kit';
import { type ZodType, z } from 'zod/v4';
import { INVALID_REQUEST_ERROR_CODE, METHOD_NOT_FOUND_ERROR_CODE } from './constants';
import { InvalidRpcRequest } from './errors';

export type { JSONLike, JsonRpcParams } from '@repo/api-kit';

export type JsonRpcRequest = {
    jsonrpc: '2.0';
    id: number | string;
    method: string;
    params?: JsonRpcParams;
};

export type JsonRpcResponse = {
    jsonrpc: '2.0';
} & (
    | {
          id: number | string;
          result: JSONLike;
      }
    | {
          id: number | string | null;
          error: JsonRpcError;
      }
);

export type JsonRpcError = {
    code: number;
    message: string;
    data?: unknown;
};

/**
 * Creates invalid request error response. Uses error code -32600.
 */
export function invalidRequest(id: JsonRpcResponse['id']): JsonRpcResponse {
    return {
        jsonrpc: '2.0',
        id,
        error: { code: INVALID_REQUEST_ERROR_CODE, message: 'Invalid Request' }
    };
}

export function request({
    id,
    method,
    params
}: {
    id: JsonRpcRequest['id'];
    method: JsonRpcRequest['method'];
    params?: JsonRpcParams;
}): JsonRpcRequest {
    return params === undefined ? { jsonrpc: '2.0', id, method } : { jsonrpc: '2.0', id, method, params };
}

export function response({
    id,
    result
}: {
    id: Exclude<JsonRpcResponse['id'], null>;
    result: JSONLike;
}): JsonRpcResponse {
    return {
        jsonrpc: '2.0',
        id,
        result
    };
}

export function errorResponse({ id, error }: { id: JsonRpcResponse['id']; error: JsonRpcError }): JsonRpcResponse {
    return {
        jsonrpc: '2.0',
        id,
        error
    };
}

export function bundlerNotEnabledResponse(id: JsonRpcResponse['id']): JsonRpcResponse {
    return errorResponse({
        id,
        error: { message: 'Bundler is not enabled', code: METHOD_NOT_FOUND_ERROR_CODE }
    });
}

// Caps what a request can put into logs, responses and metric labels; real method names are under 50 chars.
export const MAX_RPC_METHOD_NAME_LENGTH = 128;
export const MAX_RPC_REQUEST_ID_LENGTH = 128;
export const rpcMethodNameSchema = z.string().max(MAX_RPC_METHOD_NAME_LENGTH);
export const rpcRequestIdSchema = z.union([z.string().max(MAX_RPC_REQUEST_ID_LENGTH), z.number()]);

export const rpcParamsSchema = z.union([z.array(z.unknown()), z.record(z.string(), z.unknown()), z.null()]);

export function rpcRequestSchemaOf<Params extends ZodType>(params: Params) {
    return z.object({
        id: rpcRequestIdSchema,
        jsonrpc: z.literal('2.0'),
        method: rpcMethodNameSchema,
        params: params.optional()
    });
}

export const rpcRequestSchema = rpcRequestSchemaOf(rpcParamsSchema);

export function requestIdOf(item: unknown): JsonRpcResponse['id'] {
    const id = typeof item === 'object' && item !== null && 'id' in item ? rpcRequestIdSchema.safeParse(item.id) : null;
    return id?.success ? id.data : null;
}

export function invalidRequestFor(item: unknown): JsonRpcResponse {
    return invalidRequest(requestIdOf(item));
}

// Lets only JSON-RPC response fields reach the client. Keep members `unknown`: a stricter shape
// fails serialization on an odd node reply and turns the whole batch into an internal error.
const rpcResponseSchema = z.object({
    jsonrpc: z.unknown().optional(),
    id: z.unknown().optional(),
    result: z.unknown().optional(),
    error: z.unknown().optional()
});

export const responseOrBatch = z.union([rpcResponseSchema, rpcResponseSchema.array()]);

export const MAX_RPC_BATCH_SIZE = 20;

// An O(1) gate to run before any per-item work: validating an unbounded array costs time and heap per item.
export function assertBatchWithinLimit(body: unknown, maxBatchSize = MAX_RPC_BATCH_SIZE): void {
    if (Array.isArray(body) && body.length > maxBatchSize) {
        throw new InvalidRpcRequest(`Batch too large: at most ${maxBatchSize} requests per batch`);
    }
}
