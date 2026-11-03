import { Agent } from 'undici';
import { upstreamRpcDuration } from '#utils/metrics';
import { UpstreamTimeoutError } from './errors';
import { type JsonRpcError, type JsonRpcParams, type JsonRpcRequest, type JsonRpcResponse, request } from './json-rpc';

// Without this, a connect with no ready endpoint behind it hangs for undici's 10s default.
const CONNECT_TIMEOUT_MS = 2_000;

const upstreamAgent = new Agent({ connect: { timeout: CONNECT_TIMEOUT_MS } });

// The global fetch honours undici's `dispatcher`; @types/node just doesn't model it on RequestInit.
export const withUpstreamAgent = { dispatcher: upstreamAgent } as unknown as RequestInit;

let requestTimeoutMs: number | undefined;

export function setUpstreamRequestTimeout(timeoutMs: number | undefined): void {
    requestTimeoutMs = timeoutMs;
}

export function isDeadlineHit(err: unknown): boolean {
    return err instanceof DOMException && err.name === 'TimeoutError';
}

type UpstreamOutcome = 'ok' | 'rpc_error' | 'transport_error' | 'timeout';

function upstreamOutcome(body: unknown): UpstreamOutcome {
    return typeof body === 'object' && body !== null && 'error' in body ? 'rpc_error' : 'ok';
}

export interface NodeRpc {
    /** `metricMethod` is the upstream metric's label; pass the handler's registered name when `method` is client-chosen. */
    delegate(
        id: JsonRpcRequest['id'],
        method: JsonRpcRequest['method'],
        params?: JsonRpcParams,
        metricMethod?: string
    ): Promise<JsonRpcResponse>;
    /** The answer a caller may see for an error a handler did not expect; every other one is masked. */
    publicError?(error: unknown): JsonRpcError | undefined;
}

export class NodeRpcClient implements NodeRpc {
    protected readonly url: string;

    constructor(url: string) {
        this.url = url;
    }

    async delegate(
        id: JsonRpcRequest['id'],
        method: JsonRpcRequest['method'],
        params?: JsonRpcParams,
        metricMethod: string = method
    ): Promise<JsonRpcResponse> {
        const body = JSON.stringify(request({ id, method, params }));
        const parsed = await this.observeUpstream(metricMethod, async () => {
            const res = await this.rawDelegate(body, this.deadlineFor(method));

            // you can't just use response.body, which would be much faster
            // because the framework doesn't handle it nicely in case of batch requests
            // TODO research if that can be improved
            return (await res.json()) as JsonRpcResponse;
        });
        return this.normalize(parsed);
    }

    async rawDelegate(body: string | Uint8Array, signal?: AbortSignal): ReturnType<typeof fetch> {
        return await fetch(this.url, {
            method: 'POST',
            body: body,
            headers: { 'Content-Type': 'application/json' },
            signal,
            ...withUpstreamAgent
        });
    }

    protected deadlineFor(_method: string): AbortSignal | undefined {
        return requestTimeoutMs === undefined ? undefined : AbortSignal.timeout(requestTimeoutMs);
    }

    protected normalize(response: JsonRpcResponse): JsonRpcResponse {
        return response;
    }

    protected async observeUpstream<T>(method: string, call: () => Promise<T>): Promise<T> {
        const end = upstreamRpcDuration.startTimer({ method });
        try {
            const body = await call();
            end({ outcome: upstreamOutcome(body) });
            return body;
        } catch (err) {
            if (isDeadlineHit(err)) {
                end({ outcome: 'timeout' });
                throw new UpstreamTimeoutError();
            }
            end({ outcome: 'transport_error' });
            throw err;
        }
    }
}
