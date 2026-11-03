import type { PublicClient } from 'viem';
import type { ExternalRpc } from '#chains/evm/rpc/target-rpc';
import type { ContractDeployment, CreateContractDeployment } from '#repositories/contract-deployments-repository';
import type { RpcContext } from '#rpc/rpc-service';
import type { DeploymentContext } from './contract-deployment-context';
import type { DispatcherConfig } from './methods/dispatchers';
import type { Authorizer, WalletAuthorizer } from './permissions';
import type { ServiceAuthorizer } from './permissions/service-authorizer';

export type DeploymentHooks = {
    onDeployStart: (data: CreateContractDeployment) => Promise<ContractDeployment>;
    onDeploySuccess: (id: ContractDeployment['id']) => Promise<void>;
    onDeployError: (id: ContractDeployment['id'], msg: string) => Promise<void>;
};

export type BaseContext = RpcContext & {
    targetRpc: ExternalRpc;
    bundlerRpc: ExternalRpc | null;
    dispatcherConfig?: DispatcherConfig;
    deployment: null | DeploymentContext;
};

export type AuthorizedRpcContext = BaseContext & {
    authorizer: Authorizer;
    /** Whether the policy listener (`/admit` + `/judge`) is mounted on the
     * server. Read by full-sequencer-access eth_call to decide whether to
     * rewrite to debug_traceCall (the validator is active and would otherwise
     * reject the simulated `from`) or forward as-is. */
    policyEnabled: boolean;
};

export type BundlerRpcContext = AuthorizedRpcContext & {
    bundlerRpc: ExternalRpc;
    /** Optional dispatcher config for smart account verification */
    dispatcherConfig?: DispatcherConfig;
    /** RPC client for dispatcher verification (reading bytecode/storage) */
    rpcClient: PublicClient;
};

export type WalletContext = BaseContext & {
    walletAuthorizer: WalletAuthorizer;
};

export type ServiceContext = BaseContext & {
    serviceAuthorizer: ServiceAuthorizer;
};
