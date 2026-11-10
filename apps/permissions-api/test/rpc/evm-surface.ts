import pino from 'pino';
import type { AuthorizedRpcContext } from '#chains/evm/rpc/contexts';
import { EVM_CALL_PARAMS, evmRpc } from '#chains/evm/rpc/index';
import { type EvmRpcSettings, evmRpcSettings } from '#chains/evm/rpc/settings';
import type { ChainRpcSurface, RpcServices } from '#rpc/chain-rpc';
import type { TargetChainType } from '#utils/target-chain';

// A node nothing listens on, with every optional service off.
export function testRpcServices(overrides: Partial<RpcServices> = {}): RpcServices {
    return {
        nodeUrl: 'http://127.0.0.1:1',
        repos: {} as never,
        methodAuthService: {} as never,
        multiOrgEnabled: false,
        policyEnabled: false,
        disclosureMethodsEnabled: false,
        ...overrides
    };
}

export function evmSurface(
    overrides: Partial<RpcServices> = {},
    variant: TargetChainType = 'zksync-os',
    settings: Partial<EvmRpcSettings> = {}
): ChainRpcSurface {
    return evmRpc(variant, { ...evmRpcSettings({}), ...settings })(testRpcServices(overrides));
}

export function evmContext(
    context: Pick<AuthorizedRpcContext, 'targetRpc' | 'authorizer'> & Partial<AuthorizedRpcContext>
): AuthorizedRpcContext {
    return {
        callParams: EVM_CALL_PARAMS,
        bundlerRpc: null,
        deployment: null,
        policyEnabled: false,
        logger: pino({ level: 'silent' }),
        ...context
    };
}
