import { describe, expect, it } from 'vitest';
import { evmRpcSettings } from './settings';

describe('evmRpcSettings', () => {
    it('turns every optional service off when nothing is set', () => {
        const off = {
            publicCodeAddresses: [],
            bundlerRpcUrl: undefined,
            dispatcherConfig: { allowedBytecodeHashes: undefined, allowedImplementations: undefined }
        };

        expect(evmRpcSettings({})).toEqual(off);
        expect(
            evmRpcSettings({
                BUNDLER_ENABLED: '',
                BUNDLER_RPC_URL: '',
                DISPATCHER_SSO_BYTECODE_HASHES: '',
                DISPATCHER_SSO_IMPLEMENTATIONS: '',
                EXTRA_PUBLIC_CODE_ADDRESSES: ''
            })
        ).toEqual(off);
    });

    it('reads the bundler URL only while the bundler is on', () => {
        const url = 'http://bundler:4337';

        expect(evmRpcSettings({ BUNDLER_ENABLED: 'true', BUNDLER_RPC_URL: url }).bundlerRpcUrl).toBe(url);
        expect(evmRpcSettings({ BUNDLER_ENABLED: 'false', BUNDLER_RPC_URL: url }).bundlerRpcUrl).toBeUndefined();
    });

    it('refuses a bundler without a URL', () => {
        expect(() => evmRpcSettings({ BUNDLER_ENABLED: 'true' })).toThrow(
            'BUNDLER_RPC_URL is required when BUNDLER_ENABLED is true'
        );
    });

    it('lists the public code addresses and refuses one that is not hex', () => {
        expect(
            evmRpcSettings({
                EXTRA_PUBLIC_CODE_ADDRESSES:
                    '0x36615Cf349d7F6344891B1e7CA7C72883F5dc049, 0x0000000000000000000000000000000000008001'
            }).publicCodeAddresses
        ).toEqual(['0x36615Cf349d7F6344891B1e7CA7C72883F5dc049', '0x0000000000000000000000000000000000008001']);
        expect(() => evmRpcSettings({ EXTRA_PUBLIC_CODE_ADDRESSES: 'not-an-address' })).toThrow(
            'EXTRA_PUBLIC_CODE_ADDRESSES'
        );
    });

    it('matches smart-account bytecode hashes and implementations in lower case', () => {
        const { dispatcherConfig } = evmRpcSettings({
            DISPATCHER_SSO_BYTECODE_HASHES: '0xABC,0xdef',
            DISPATCHER_SSO_IMPLEMENTATIONS: '0x36615Cf349d7F6344891B1e7CA7C72883F5dc049'
        });

        expect(dispatcherConfig.allowedBytecodeHashes).toEqual(new Set(['0xabc', '0xdef']));
        expect(dispatcherConfig.allowedImplementations).toEqual(
            new Set(['0x36615cf349d7f6344891b1e7ca7c72883f5dc049'])
        );
    });
});
