import type { RpcObserver } from '@repo/api-kit';
import { keccak256 } from 'viem';
import { describe, expect, it, vi } from 'vitest';
import type { ExternalRpc } from '#chains/evm/rpc/target-rpc';
import { INTERNAL_RPC_ERROR } from '#rpc/constants';
import type { JsonRpcResponse } from '#rpc/json-rpc';
import { EIP_7966_TIMEOUT_CODE, SEQUENCER_RATE_LIMIT_ERROR_CODE } from './constants';
import { forwardAndRecordSubmission } from './rpc-observer';

const RAW_TX = '0xdeadbeef' as const;

function contextWith(response: JsonRpcResponse) {
    const recordSubmission = vi.fn(async () => {});
    const recordRejection = vi.fn(async () => {});
    const recordThrottled = vi.fn(async () => {});
    const targetRpc = { submitRawTransaction: vi.fn(async () => response) } as unknown as ExternalRpc;
    const rpcObserver: RpcObserver = {
        recordDenial: vi.fn(),
        recordSubmission,
        recordRejection,
        recordThrottled,
        flush: vi.fn(async () => {})
    };
    return { targetRpc, rpcObserver, recordSubmission, recordRejection, recordThrottled };
}

describe('forwardAndRecordSubmission', () => {
    const rejectionCodes = [-32000, -32003, INTERNAL_RPC_ERROR];

    it('records a receipt when the upstream accepts the tx', async () => {
        const { targetRpc, rpcObserver, recordSubmission } = contextWith({
            jsonrpc: '2.0',
            id: 1,
            result: '0xhash'
        });
        await forwardAndRecordSubmission({ targetRpc, rpcObserver }, 1, RAW_TX);
        expect(recordSubmission).toHaveBeenCalledWith(RAW_TX);
    });

    it('treats an EIP-7966 timeout as accepted, records a receipt and returns the tx hash', async () => {
        const { targetRpc, rpcObserver, recordSubmission } = contextWith({
            jsonrpc: '2.0',
            id: 1,
            error: { code: EIP_7966_TIMEOUT_CODE, message: 'timeout' }
        });
        const response = await forwardAndRecordSubmission({ targetRpc, rpcObserver }, 1, RAW_TX);
        expect(recordSubmission).toHaveBeenCalledWith(RAW_TX);
        expect(response).toEqual({ jsonrpc: '2.0', id: 1, result: keccak256(RAW_TX) });
    });

    it('passes a -32003 rejection through to the caller', async () => {
        const rejection: JsonRpcResponse = {
            jsonrpc: '2.0',
            id: 1,
            error: { code: -32003, message: 'transaction rejected during execution: FilteredByValidator' }
        };
        const { targetRpc, rpcObserver } = contextWith(rejection);
        expect(await forwardAndRecordSubmission({ targetRpc, rpcObserver }, 1, RAW_TX)).toEqual(rejection);
    });

    it.each(rejectionCodes)('records a rejection with the upstream error code %i', async (code) => {
        const { targetRpc, rpcObserver, recordSubmission, recordRejection } = contextWith({
            jsonrpc: '2.0',
            id: 1,
            error: { code, message: 'boom' }
        });
        await forwardAndRecordSubmission({ targetRpc, rpcObserver }, 1, RAW_TX);
        expect(recordSubmission).not.toHaveBeenCalled();
        expect(recordRejection).toHaveBeenCalledWith(RAW_TX, code);
    });

    it('records a rate limit as throttled, not as a rejection', async () => {
        const { targetRpc, rpcObserver, recordSubmission, recordRejection, recordThrottled } = contextWith({
            jsonrpc: '2.0',
            id: 1,
            error: { code: SEQUENCER_RATE_LIMIT_ERROR_CODE, message: 'bank exhausted', data: { retryAfterMs: 1200 } }
        });
        await forwardAndRecordSubmission({ targetRpc, rpcObserver }, 1, RAW_TX);
        expect(recordThrottled).toHaveBeenCalledWith(RAW_TX, SEQUENCER_RATE_LIMIT_ERROR_CODE);
        expect(recordRejection).not.toHaveBeenCalled();
        expect(recordSubmission).not.toHaveBeenCalled();
    });

    it('passes the rate-limit retry hint through to the caller', async () => {
        const response: JsonRpcResponse = {
            jsonrpc: '2.0',
            id: 1,
            error: { code: SEQUENCER_RATE_LIMIT_ERROR_CODE, message: 'bank exhausted', data: { retryAfterMs: 1200 } }
        };
        const { targetRpc, rpcObserver } = contextWith(response);
        expect(await forwardAndRecordSubmission({ targetRpc, rpcObserver }, 1, RAW_TX)).toEqual(response);
    });

    it('returns the upstream response unchanged when no recorder is present', async () => {
        const response: JsonRpcResponse = { jsonrpc: '2.0', id: 1, result: '0xhash' };
        const targetRpc = { submitRawTransaction: vi.fn(async () => response) } as unknown as ExternalRpc;
        expect(await forwardAndRecordSubmission({ targetRpc, rpcObserver: undefined }, 1, RAW_TX)).toBe(response);
    });
});
