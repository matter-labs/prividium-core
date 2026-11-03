import { describe, expect, vi } from 'vitest';
import { UnauthorizedRpcError } from '#rpc/errors';
import { it } from '#test/rpc/test-bundler-env';
import { eth_getUserOperationByHash } from './eth_getUserOperationByHash';
import { eth_getUserOperationReceipt } from './eth_getUserOperationReceipt';

for (const handler of [eth_getUserOperationByHash, eth_getUserOperationReceipt]) {
    describe(handler.name, () => {
        it('rejects unauthorized callers before contacting the bundler', async ({
            reqContext,
            authorizer,
            bundlerRpc
        }) => {
            const denied = new UnauthorizedRpcError();
            const addresses = vi.spyOn(authorizer, 'associatedAddresses').mockRejectedValue(denied);
            const send = vi.spyOn(bundlerRpc, 'send');
            try {
                await expect(handler.handle(reqContext, handler.name, ['0x1234'], 1)).rejects.toBe(denied);
                expect(send.mock.calls.length).toBe(0);
            } finally {
                addresses.mockRestore();
                send.mockRestore();
            }
        });
    });
}
