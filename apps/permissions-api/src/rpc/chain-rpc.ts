import type { Chain, ChainModule, ChainModuleRef, RpcObserverFactory, TableChain } from '@repo/api-kit';
import type { ZodType } from 'zod/v4';
import type { AuthorizerFactory } from '#chains/evm/rpc/permissions/authorizer';
import type { Repositories } from '#db/index';
import type { UserWithRoles } from '#repositories/users-repository';
import type { RpcTransportRequest } from '#routes/rpc-transport';
import type { MethodAuthorizer } from '#services/authorization-service';
import type { JsonRpcResponse } from './json-rpc';

export interface RpcRequestHandler {
    handle(rawBody: unknown): Promise<JsonRpcResponse | JsonRpcResponse[]>;
}

export type RpcServices = {
    nodeUrl: string;
    maxBatchSize?: number;
    repos: Pick<Repositories, 'users' | 'contractEventsPermissions' | 'contracts'>;
    methodAuthService: MethodAuthorizer;
    multiOrgEnabled: boolean;
    policyEnabled: boolean;
    disclosureMethodsEnabled: boolean;
    rpcObserverFor?: RpcObserverFactory;
    authorizerFor?: AuthorizerFactory;
};

export interface ChainRpcSurface {
    // Every name a route lists: the only values an RPC metric label may take; any other counts as `unknown`.
    readonly methodNames: ReadonlySet<string>;
    // What a call's params may be, alone or in a batch; any other shape is refused before a handler runs.
    readonly params: ZodType;
    proxy(request: RpcTransportRequest): Promise<RpcRequestHandler>;
    // `/rpc/service` and `/rpc/wallet/:token` are not mounted for a chain that leaves them out.
    readonly service?: (request: RpcTransportRequest) => RpcRequestHandler;
    readonly wallet?: (request: RpcTransportRequest, user: UserWithRoles) => RpcRequestHandler;
}

export type ChainRpc = (services: RpcServices) => ChainRpcSurface;

export interface ProxiedChain extends Chain {
    readonly rpc: ChainRpc;
}

export type ProxiedChainModule<T extends string = string> = ChainModule<T, ProxiedChain | TableChain>;

export type ProxiedChainModuleRef = ChainModuleRef<ProxiedChain | TableChain>;
