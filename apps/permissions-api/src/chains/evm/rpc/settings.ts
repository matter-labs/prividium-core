import type { ChainEnv } from '@repo/api-kit';
import type { Address, Hex } from 'viem';
import { z } from 'zod/v4';
import { booleanFromString, commaSeparatedString } from '#utils/schemas/env-values';
import { hexSchema } from '#utils/schemas/hex-schema';
import type { DispatcherConfig } from './methods/dispatchers';

export type EvmRpcSettings = {
    // Basic data for these addresses can be queried (code, nonce, balance)
    publicCodeAddresses: Address[];
    bundlerRpcUrl: string | undefined;
    dispatcherConfig: DispatcherConfig;
};

const settingsSchema = z
    .object({
        BUNDLER_ENABLED: booleanFromString.default(false),
        BUNDLER_RPC_URL: z.string().optional(),
        DISPATCHER_SSO_BYTECODE_HASHES: z.string().optional(),
        DISPATCHER_SSO_IMPLEMENTATIONS: z.string().optional(),
        EXTRA_PUBLIC_CODE_ADDRESSES: commaSeparatedString.pipe(hexSchema.array()).default([])
    })
    .refine((settings) => !settings.BUNDLER_ENABLED || Boolean(settings.BUNDLER_RPC_URL), {
        message: 'BUNDLER_RPC_URL is required when BUNDLER_ENABLED is true',
        path: ['BUNDLER_RPC_URL']
    });

export function evmRpcSettings(env: ChainEnv): EvmRpcSettings {
    // As in the core env, an empty value counts as unset.
    const parsed = settingsSchema.safeParse(
        Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ''))
    );
    if (!parsed.success) {
        throw new Error(`Invalid environment variables:\n${z.prettifyError(parsed.error)}`);
    }
    const settings = parsed.data;
    return {
        publicCodeAddresses: settings.EXTRA_PUBLIC_CODE_ADDRESSES,
        bundlerRpcUrl: settings.BUNDLER_ENABLED ? settings.BUNDLER_RPC_URL : undefined,
        dispatcherConfig: {
            allowedBytecodeHashes: settings.DISPATCHER_SSO_BYTECODE_HASHES
                ? new Set(settings.DISPATCHER_SSO_BYTECODE_HASHES.split(',').map((h) => h.toLowerCase() as Hex))
                : undefined,
            allowedImplementations: settings.DISPATCHER_SSO_IMPLEMENTATIONS
                ? new Set(settings.DISPATCHER_SSO_IMPLEMENTATIONS.split(',').map((a) => a.toLowerCase() as Address))
                : undefined
        }
    };
}
