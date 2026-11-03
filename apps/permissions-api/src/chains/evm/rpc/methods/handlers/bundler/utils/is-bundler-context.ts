import type { AuthorizedRpcContext } from '#chains/evm/rpc/contexts';
import type { ExternalRpc } from '#chains/evm/rpc/target-rpc';
import { RpcMethodNotFound } from '#rpc/errors';

export type BundlerContext = AuthorizedRpcContext & { bundlerRpc: ExternalRpc };

export function isBundlerContext(context: AuthorizedRpcContext): asserts context is BundlerContext {
    if (!context.bundlerRpc) {
        throw new RpcMethodNotFound('Bundler is not enabled');
    }
}
