import { rpcActorTypeSchema } from '@repo/api-kit';
import { z } from 'zod/v4';
import { TargetRpc } from '#chains/evm/rpc/target-rpc';
import { SERVICE_NAME } from '#middleware/audit-context';
import type { RpcTransportRequest } from '#routes/rpc-transport';
import type { ChainRpc } from '#rpc/chain-rpc';
import { RpcCallHandler } from '#rpc/rpc-service';
import { TransactionClassifier } from '#services/transaction-classifier';
import { actorLogContext } from '#utils/actor-log-context';
import type { TargetChainType } from '#utils/target-chain';
import { isWatchdog } from '#utils/watchdog';
import type { AuthorizedRpcContext, ServiceContext, WalletContext } from './contexts';
import { ContractDeploymentContext } from './contract-deployment-context';
import { EventPermissionVerifier } from './event-permission-verifier';
import { fullAccessHandlers, regularHandlers, watchdogHandlers } from './handler-sets';
import { createBaseRpcMethodList } from './methods/base-rpc-method-list';
import { serviceHandlers } from './methods/service-rpc-method-list';
import { walletHandlers } from './methods/wallet-rpc-method-list';
import { RpcAuthorizer, WalletAuthorizer } from './permissions';
import { ServiceAuthorizer } from './permissions/service-authorizer';
import type { EvmRpcSettings } from './settings';

// Every name some route registers, with every optional handler switched on.
const EVM_RPC_METHOD_NAMES: ReadonlySet<string> = new Set(
    [...createBaseRpcMethodList([], true), ...walletHandlers, ...serviceHandlers].map(({ name }) => name)
);

export const EVM_CALL_PARAMS = z.array(z.unknown());

function correlationContext(request: RpcTransportRequest) {
    return {
        ip: request.ip ?? null,
        requestId: request.requestId ?? null,
        traceId: request.traceId ?? null
    };
}

function actorOrganizationId(request: RpcTransportRequest): string | null {
    if (request.auth.type === 'user') return request.auth.currentUser().organizationId;
    if (request.auth.type === 'm2m_app') return request.auth.currentM2mApp().ownerOrganizationId;
    return null;
}

export function evmRpc(variant: TargetChainType, settings: EvmRpcSettings): ChainRpc {
    return (services) => {
        const eventVerifier = new EventPermissionVerifier(services.repos, services.multiOrgEnabled);
        const transactionClassifier = new TransactionClassifier(new TargetRpc(services.nodeUrl, variant));

        return {
            methodNames: EVM_RPC_METHOD_NAMES,
            params: EVM_CALL_PARAMS,

            async proxy(request) {
                const actor = actorLogContext(request);
                const actorType = rpcActorTypeSchema.safeParse(actor.actorType);
                const targetRpc = new TargetRpc(services.nodeUrl, variant);
                const coreAuthorizer = new RpcAuthorizer(
                    request.auth,
                    services.methodAuthService,
                    request.repos,
                    eventVerifier,
                    targetRpc,
                    request.log.child({ role: 'rpc', actor }),
                    request.requestId
                );
                const context: AuthorizedRpcContext = {
                    maxBatchSize: services.maxBatchSize,
                    callParams: EVM_CALL_PARAMS,
                    targetRpc,
                    bundlerRpc:
                        settings.bundlerRpcUrl === undefined ? null : new TargetRpc(settings.bundlerRpcUrl, variant),
                    authorizer:
                        services.authorizerFor === undefined
                            ? coreAuthorizer
                            : services.authorizerFor(request, coreAuthorizer),
                    rpcObserver: services.rpcObserverFor?.({
                        origin: 'rpc',
                        actorType: actorType.success ? actorType.data : 'anonymous',
                        actorId: actor.actorId,
                        organizationId: actorOrganizationId(request),
                        ...correlationContext(request)
                    }),
                    dispatcherConfig: settings.dispatcherConfig,
                    policyEnabled: services.policyEnabled,
                    deployment: new ContractDeploymentContext(request.repos, () => ({
                        requestId: request.requestId,
                        traceId: request.traceId,
                        operation: 'POST /rpc',
                        actorId: request.auth.actorId(),
                        actorType: request.auth.targetType,
                        authSubject: request.auth.isApiKeyAuth
                            ? request.auth.currentApiKeyId()
                            : request.auth.tokenHash,
                        serviceName: SERVICE_NAME,
                        method: 'POST',
                        url: '/rpc',
                        ip: request.ip ?? null,
                        userAgent: request.headers['user-agent'] ?? null
                    })),
                    logger: request.log.child({ role: 'rpc', actor })
                };

                if (request.auth?.type === 'user' && isWatchdog(request.auth.currentUser())) {
                    return watchdogHandlers(context, settings.publicCodeAddresses);
                }
                if (await context.authorizer.hasFullSequencerAccess()) {
                    return fullAccessHandlers(context, services.disclosureMethodsEnabled);
                }
                return regularHandlers(context, settings.publicCodeAddresses, services.disclosureMethodsEnabled);
            },

            service(request) {
                return new RpcCallHandler<ServiceContext>(serviceHandlers, {
                    maxBatchSize: services.maxBatchSize,
                    callParams: EVM_CALL_PARAMS,
                    targetRpc: new TargetRpc(services.nodeUrl, variant),
                    logger: request.log.child({ role: 'service-rpc', actor: actorLogContext(request) }),
                    serviceAuthorizer: new ServiceAuthorizer(request.auth),
                    bundlerRpc: null,
                    deployment: null
                });
            },

            wallet(request, user) {
                return new RpcCallHandler<WalletContext>(walletHandlers, {
                    maxBatchSize: services.maxBatchSize,
                    callParams: EVM_CALL_PARAMS,
                    targetRpc: new TargetRpc(services.nodeUrl, variant),
                    logger: request.log.child({
                        role: 'wallet-rpc',
                        actor: {
                            actorType: 'user',
                            actorId: user.id,
                            traceId: request.traceId ?? null,
                            requestId: request.requestId ?? null
                        }
                    }),
                    rpcObserver: services.rpcObserverFor?.({
                        origin: 'rpc_wallet',
                        actorType: 'user',
                        actorId: user.id,
                        organizationId: user.organizationId,
                        ...correlationContext(request)
                    }),
                    walletAuthorizer: new WalletAuthorizer(
                        user,
                        request.repos,
                        services.methodAuthService,
                        transactionClassifier,
                        request.requestId
                    ),
                    bundlerRpc: null,
                    deployment: new ContractDeploymentContext(request.repos, () => ({
                        requestId: request.requestId,
                        traceId: request.traceId,
                        operation: 'POST /rpc/wallet/:token',
                        actorId: user.id,
                        actorType: 'user',
                        authSubject: 'wallet-token',
                        serviceName: SERVICE_NAME,
                        method: 'POST',
                        url: '/rpc/wallet/:token',
                        ip: request.ip ?? null,
                        userAgent: request.headers['user-agent'] ?? null
                    }))
                });
            }
        };
    };
}
