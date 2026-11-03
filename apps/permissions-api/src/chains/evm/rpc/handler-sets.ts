import type { Address } from 'viem';
import { forbiddenMethod } from '#rpc/generic-handlers/forbidden-method';
import { RpcCallHandler } from '#rpc/rpc-service';
import type { AuthorizedRpcContext } from './contexts';
import { createBaseRpcMethodList } from './methods/base-rpc-method-list';
import { requireFullSequencerAccess } from './methods/generic-handlers/require-full-sequencer-access';
import { bundlerHandlers } from './methods/handlers/bundler';
import { fullSequencerAccessBroadcastTx } from './methods/handlers/full-sequencer-access-broadcast-tx';
import { fullSequencerAccessEthCall } from './methods/handlers/full-sequencer-access-eth-call';
import { prividium_accountDataDisclosure } from './methods/handlers/prividium_accountDataDisclosure';
import { prividium_tokenBalanceDisclosure } from './methods/handlers/prividium_tokenBalanceDisclosure';
import { prividium_tokenSupplyDisclosure } from './methods/handlers/prividium_tokenSupplyDisclosure';
import { createWatchdogRpcMethodList } from './methods/watchdog-rpc-method-list';

export function fullAccessHandlers(
    context: AuthorizedRpcContext,
    disclosureMethodsEnabled: boolean = false
): RpcCallHandler<AuthorizedRpcContext> {
    const bundlerMethods = bundlerHandlers.map(({ name }) => requireFullSequencerAccess(name, 'bundlerRpc'));
    const disclosureMethods = disclosureMethodsEnabled
        ? [prividium_accountDataDisclosure, prividium_tokenSupplyDisclosure, prividium_tokenBalanceDisclosure]
        : [];
    return new RpcCallHandler(
        [fullSequencerAccessBroadcastTx, fullSequencerAccessEthCall, ...bundlerMethods, ...disclosureMethods],
        context,
        requireFullSequencerAccess('unknown')
    );
}

export function watchdogHandlers(
    context: AuthorizedRpcContext,
    publicCodeAddresses: Address[]
): RpcCallHandler<AuthorizedRpcContext> {
    return new RpcCallHandler<AuthorizedRpcContext>(
        createWatchdogRpcMethodList(publicCodeAddresses),
        context,
        forbiddenMethod('unknown')
    );
}

export function regularHandlers(
    context: AuthorizedRpcContext,
    publicCodeAddresses: Address[],
    disclosureMethodsEnabled: boolean
): RpcCallHandler<AuthorizedRpcContext> {
    return new RpcCallHandler(createBaseRpcMethodList(publicCodeAddresses, disclosureMethodsEnabled), context);
}
