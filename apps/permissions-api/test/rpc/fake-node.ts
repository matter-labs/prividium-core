import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

export type NodeCall = { id: number | string; method: string; params?: unknown };

export type FakeNode = {
    url: string;
    calls: NodeCall[];
    close(): Promise<void>;
};

// A JSON-RPC node on a local port: answers each call with `answer` and keeps the calls it got.
export async function fakeNode(answer: (call: NodeCall) => object = () => ({ result: '0x1' })): Promise<FakeNode> {
    const calls: NodeCall[] = [];
    const server = createServer((request, response) => {
        let body = '';
        request.on('data', (chunk) => {
            body += chunk;
        });
        request.on('end', () => {
            const { id, method, params } = JSON.parse(body) as NodeCall;
            const call = params === undefined ? { id, method } : { id, method, params };
            calls.push(call);
            response.setHeader('content-type', 'application/json');
            response.end(JSON.stringify({ jsonrpc: '2.0', id, ...answer(call) }));
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    return {
        url: `http://127.0.0.1:${port}`,
        calls,
        close: () => new Promise((resolve) => server.close(() => resolve()))
    };
}
