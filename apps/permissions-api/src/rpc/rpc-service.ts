import type { RpcObserver } from '@repo/api-kit';
import type { Address, PublicClient } from 'viem';
import { z } from 'zod/v4';
import type { ContractDeployment, CreateContractDeployment } from '#repositories/contract-deployments-repository';
import type { PinoLogger } from '#utils/logger';
import { jsonRpcOperationCounter, jsonRpcOperationDuration } from '#utils/metrics';
import { INTERNAL_RPC_ERROR } from './constants';
import type { DeploymentContext } from './contract-deployment-context';
import { ForbiddenRpcError, InvalidRpcRequest, RpcException, WrongArguments } from './errors';
import { FilteredReadRpcError } from './filtered-read-error';
import {
    assertBatchWithinLimit,
    errorResponse,
    type JsonRpcResponse,
    rpcMethodNameSchema,
    rpcRequestIdSchema
} from './json-rpc';
import { createBaseRpcMethodList } from './methods/base-rpc-method-list';
import type { DispatcherConfig } from './methods/dispatchers';
import { forbiddenMethod, methodNotFound } from './methods/generic-handlers';
import { requireFullSequencerAccess } from './methods/generic-handlers/require-full-sequencer-access';
import { bundlerHandlers } from './methods/handlers/bundler';
import { fullSequencerAccessBroadcastTx } from './methods/handlers/full-sequencer-access-broadcast-tx';
import { fullSequencerAccessEthCall } from './methods/handlers/full-sequencer-access-eth-call';
import { prividium_accountDataDisclosure } from './methods/handlers/prividium_accountDataDisclosure';
import { prividium_tokenBalanceDisclosure } from './methods/handlers/prividium_tokenBalanceDisclosure';
import { prividium_tokenSupplyDisclosure } from './methods/handlers/prividium_tokenSupplyDisclosure';
import { createWatchdogRpcMethodList } from './methods/watchdog-rpc-method-list';
import type { Authorizer, WalletAuthorizer } from './permissions';
import type { ServiceAuthorizer } from './permissions/service-authorizer';
import { publicNodeError } from './public-node-error';
import { type ExternalRpc, TargetRpcCallError } from './target-rpc';
import { waitForAll } from './wait-for-all';

export const rpcReqSchema = z.object({
    id: rpcRequestIdSchema,
    jsonrpc: z.literal('2.0'),
    method: rpcMethodNameSchema,
    params: z.array(z.any()).optional().default([])
});

export type DeploymentHooks = {
    onDeployStart: (data: CreateContractDeployment) => Promise<ContractDeployment>;
    onDeploySuccess: (id: ContractDeployment['id']) => Promise<void>;
    onDeployError: (id: ContractDeployment['id'], msg: string) => Promise<void>;
};

export type BaseContext = {
    maxBatchSize?: number;
    targetRpc: ExternalRpc;
    bundlerRpc: ExternalRpc | null;
    dispatcherConfig?: DispatcherConfig;
    logger: PinoLogger;
    deployment: null | DeploymentContext;
    /** A feature's per-request observer; absent when no feature asked to watch this request. */
    rpcObserver?: RpcObserver;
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

export interface MethodHandler<Ctx, TSchema extends z.ZodType> {
    name: string;
    paramsSchema: TSchema;
    handle(context: Ctx, method: string, params: z.infer<TSchema>, id: number | string): Promise<JsonRpcResponse>;
}

export class RpcCallHandler<Ctx extends BaseContext> {
    private handlers: Map<string, MethodHandler<Ctx, z.ZodType>>;
    private defaultHandler: MethodHandler<Ctx, z.ZodType>;
    private context: Ctx;

    constructor(
        handlers: MethodHandler<Ctx, z.ZodType>[],
        context: Ctx,
        defaultHandler: MethodHandler<Ctx, z.ZodType> = methodNotFound('unknown')
    ) {
        this.context = context;
        this.handlers = new Map(handlers.map((handler) => [handler.name, handler]));
        this.defaultHandler = defaultHandler;
    }

    async handle(rawBody: unknown): Promise<JsonRpcResponse | JsonRpcResponse[]> {
        // Batch request: array of requests
        if (Array.isArray(rawBody)) {
            if (rawBody.length === 0) {
                throw new InvalidRpcRequest();
            }
            assertBatchWithinLimit(rawBody, this.context.maxBatchSize);
            const responses = await waitForAll(rawBody.map(async (item) => this.handleSingleRequest(item)));
            await this.context.rpcObserver?.flush();
            return responses;
        }

        // Single request
        const response = await this.handleSingleRequest(rawBody);
        await this.context.rpcObserver?.flush();
        return response;
    }

    private async handleSingleRequest(request: unknown): Promise<JsonRpcResponse> {
        const startedAt = Date.now();
        const parsed = rpcReqSchema.safeParse(request);
        const method = this.meteredMethodName(parsed.data?.method);
        try {
            const response = await this.respond(parsed);
            observeOperation(method, 'error' in response ? response.error.code : 0, startedAt);
            return response;
        } catch (e) {
            observeOperation(method, e instanceof RpcException ? e.code : INTERNAL_RPC_ERROR, startedAt);
            throw e;
        }
    }

    private async respond(parsed: z.ZodSafeParseResult<z.infer<typeof rpcReqSchema>>): Promise<JsonRpcResponse> {
        this.context.logger.info({
            message: `rpc call started`,
            rpcReqId: parsed.data?.id,
            method: parsed.data?.method
        });

        if (parsed.error) {
            this.context.logger.debug(parsed.error, 'invalid request');
            throw new InvalidRpcRequest();
        }

        const { method, params, id } = parsed.data;
        try {
            return await this.tryCall(method, params, id);
        } catch (e) {
            if (e instanceof RpcException) {
                if (e instanceof ForbiddenRpcError) {
                    // permission denial; the caller must pre-bind actor + correlation context on this logger
                    this.context.logger.warn(
                        {
                            event: 'rpc.permission_denied',
                            method,
                            rpcReqId: id,
                            denialMessage: e.message,
                            reason: e.reason
                        },
                        'RPC permission denied'
                    );
                    if (this.context.rpcObserver) {
                        // The observer labels a metric by this name; keep it inside the registered set.
                        this.context.rpcObserver.recordDenial({
                            method: this.meteredMethodName(method),
                            params,
                            error: e
                        });
                    }
                } else if (e instanceof FilteredReadRpcError) {
                    this.context.logger.error({
                        err: e.cause,
                        message: 'Target RPC error in filtered read handler',
                        id,
                        params,
                        method
                    });
                } else {
                    this.context.logger.debug(e);
                }
                return errorResponse({
                    id: parsed.data.id,
                    error: {
                        message: e.message,
                        code: e.code,
                        data: e.data
                    }
                });
            }

            const nodeError = e instanceof TargetRpcCallError ? publicNodeError(e) : undefined;
            if (nodeError) {
                this.context.logger.debug(e);
                return errorResponse({ id, error: nodeError });
            }

            this.context.logger.error({
                err: e,
                message: 'Error in handler',
                id: parsed.data?.id,
                params: parsed.data?.params,
                method: parsed.data?.method,
                cause: e instanceof Error ? e.cause : undefined
            });
            return errorResponse({
                id: parsed.data.id,
                error: {
                    code: INTERNAL_RPC_ERROR,
                    message: 'Internal error'
                }
            });
        } finally {
            this.context.logger.info({
                message: 'rpc call finished',
                rpcReqId: parsed.data?.id,
                method: parsed.data?.method
            });
        }
    }

    // Only a registered name may become a metric label: any other value is client-chosen and
    // would pin a new series for the life of the process.
    private meteredMethodName(method: string | undefined): string {
        return method !== undefined && this.handlers.has(method) ? method : 'unknown';
    }

    private async tryCall(method: string, params: unknown[] = [], id: number | string) {
        const handler = this.handlers.get(method) ?? this.defaultHandler;

        const validated = handler.paramsSchema.safeParse(params);
        if (!validated.success) {
            throw new WrongArguments();
        }

        return handler.handle(this.context, method, validated.data, id);
    }

    static forFullAccess(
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

    static forWatchdog(
        context: AuthorizedRpcContext,
        publicCodeAddresses: Address[]
    ): RpcCallHandler<AuthorizedRpcContext> {
        return new RpcCallHandler<AuthorizedRpcContext>(
            createWatchdogRpcMethodList(publicCodeAddresses),
            context,
            forbiddenMethod('unknown')
        );
    }

    static forRegularAccess(
        context: AuthorizedRpcContext,
        publicCodeAddresses: Address[],
        disclosureMethodsEnabled: boolean
    ): RpcCallHandler<AuthorizedRpcContext> {
        return new RpcCallHandler(createBaseRpcMethodList(publicCodeAddresses, disclosureMethodsEnabled), context);
    }
}

function observeOperation(method: string, statusCode: number, startedAt: number): void {
    const labels = { method, status_code: statusCode };
    jsonRpcOperationCounter.inc(labels);
    jsonRpcOperationDuration.observe(labels, (Date.now() - startedAt) / 1000);
}
