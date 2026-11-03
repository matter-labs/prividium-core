import { describe, expect, it } from 'vitest';
import { request, responseOrBatch, rpcRequestSchema } from './json-rpc';

describe('responseOrBatch', () => {
    it.each([
        { name: 'jsonrpc', reply: { id: 1, result: '0x1' } },
        { name: 'id', reply: { jsonrpc: '2.0', error: { code: -32000, message: 'rejected' } } }
    ])('serializes a node reply without $name unchanged', ({ reply }) => {
        expect(responseOrBatch.parse(reply)).toEqual(reply);
        expect(responseOrBatch.parse([reply])).toEqual([reply]);
    });
});

describe('rpcRequestSchema', () => {
    it.each([
        ['by position', [1, 'latest']],
        ['by name', { from: 2 }],
        ['none', undefined],
        ['null, as some clients send for a method without params', null]
    ])('accepts params %s', (_, params) => {
        const call = { jsonrpc: '2.0', id: 1, method: 'm', ...(params === undefined ? {} : { params }) };

        expect(rpcRequestSchema.parse(call).params).toEqual(params);
    });

    it.each([
        ['a string', 'latest'],
        ['a number', 1]
    ])('refuses params that are %s', (_, params) => {
        expect(rpcRequestSchema.safeParse({ jsonrpc: '2.0', id: 1, method: 'm', params }).success).toBe(false);
    });
});

describe('request', () => {
    it('leaves params out when the caller sent none', () => {
        expect(request({ id: 1, method: 'chain_status' })).toEqual({ jsonrpc: '2.0', id: 1, method: 'chain_status' });
        expect('params' in request({ id: 1, method: 'chain_status' })).toBe(false);
    });

    it('keeps params by position or by name', () => {
        expect(request({ id: 1, method: 'm', params: [] }).params).toEqual([]);
        expect(request({ id: 1, method: 'm', params: { a: 1 } }).params).toEqual({ a: 1 });
    });
});
