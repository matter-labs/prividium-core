import { pino } from 'pino';
import { keccak256 } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, test, vi } from 'vitest';
import type { WalletContext } from '#chains/evm/rpc/contexts';
import { EVM_CALL_PARAMS } from '#chains/evm/rpc/index';
import { eth_sendRawTransaction } from '#chains/evm/rpc/methods/wallet-rules/eth_sendRawTransaction';
import type { WalletAuthorizer } from '#chains/evm/rpc/permissions/wallet-authorizer';
import { TestExternalRpc } from '#test/rpc/test-external-rpc';

const SIGNER_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const HASH = '0x1111111111111111111111111111111111111111111111111111111111111111';

function walletContext(targetRpc: TestExternalRpc) {
    const updateTransactionHash = vi.fn(async () => {});
    const walletAuthorizer = {
        checkTransactionAllowed: vi.fn(async () => ({ authorized: true })),
        updateTransactionHash,
        userId: 'user-1'
    } as unknown as WalletAuthorizer;

    const context: WalletContext = {
        callParams: EVM_CALL_PARAMS,
        targetRpc,
        bundlerRpc: null,
        logger: pino({ level: 'silent' }),
        deployment: null,
        walletAuthorizer
    };
    return { context, updateTransactionHash };
}

function signTransfer() {
    return privateKeyToAccount(SIGNER_KEY).signTransaction({
        chainId: 1,
        nonce: 0,
        to: '0x000000000000000000000000000000000000dead',
        value: 1n,
        gas: 21000n,
        maxFeePerGas: 1n,
        maxPriorityFeePerGas: 1n
    });
}

describe('wallet-rules eth_sendRawTransaction', () => {
    test('a plain-hash success on besu stores the tx hash for receipt polling', async () => {
        const targetRpc = new TestExternalRpc();
        targetRpc.chainType = 'besu';
        targetRpc.registerDelegate('req-1', { jsonrpc: '2.0', id: 'req-1', result: HASH });
        const { context, updateTransactionHash } = walletContext(targetRpc);
        const rawTx = await signTransfer();

        const result = await eth_sendRawTransaction.handle(context, 'eth_sendRawTransaction', [rawTx], 'req-1');

        expect(result).toEqual({ jsonrpc: '2.0', id: 'req-1', result: HASH });
        expect(updateTransactionHash).toHaveBeenCalledWith(rawTx);
    });

    test('an EIP-7966 timeout on zksync-os returns the tx hash and stores it for receipt polling', async () => {
        const targetRpc = new TestExternalRpc();
        targetRpc.registerDelegate('req-1', {
            jsonrpc: '2.0',
            id: 'req-1',
            error: { code: 4, message: 'transaction not mined within timeout' }
        });
        const { context, updateTransactionHash } = walletContext(targetRpc);
        const rawTx = await signTransfer();

        const result = await eth_sendRawTransaction.handle(context, 'eth_sendRawTransaction', [rawTx], 'req-1');

        expect(result).toEqual({ jsonrpc: '2.0', id: 'req-1', result: keccak256(rawTx) });
        expect(updateTransactionHash).toHaveBeenCalledWith(rawTx);
    });
});
