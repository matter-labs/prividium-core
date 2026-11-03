import z, { type ZodType } from 'zod/v4';
import type { FastifyServer } from '#build-app';
import type { SessionsAuthValidator } from '#middleware/sessions-auth';
import type { ChainRpcSurface } from '#rpc/chain-rpc';
import { UnauthorizedRpcError } from '#rpc/errors';
import { rpcRequestSchema, rpcRequestSchemaOf } from '#rpc/json-rpc';
import { regularRpcRoutes } from './regular-rpc-routes';
import { rpcMetrics } from './rpc-metrics';
import { rpcTransport } from './rpc-transport';

type RpcRoutesOptions = {
    maxBatchSize?: number;
    surface: ChainRpcSurface;
    sessionAuthValidator: SessionsAuthValidator;
    walletRpcEnabled: boolean;
};

type ServiceRpcRoutesOptions = {
    maxBatchSize?: number;
    sessionAuthValidator: SessionsAuthValidator;
    service: NonNullable<ChainRpcSurface['service']>;
    methodNames: ReadonlySet<string>;
    callParams: ZodType;
};

type WalletRpcRoutesOptions = {
    maxBatchSize?: number;
    wallet: NonNullable<ChainRpcSurface['wallet']>;
    methodNames: ReadonlySet<string>;
    callParams: ZodType;
};

const tokenParamSchema = z.object({
    token: z.string()
});

export async function rpcRoutes(app: FastifyServer, options: RpcRoutesOptions): Promise<void> {
    const { surface } = options;
    app.register(regularRpcRoutes, {
        maxBatchSize: options.maxBatchSize,
        preHandler: options.sessionAuthValidator.buildSyncHook({
            targets: [
                { type: 'user', requiredRoles: [] },
                { type: 'tenant' },
                { type: 'm2m_app' },
                { type: 'anonymous' }
            ]
        }),
        handlersFor: (request) => surface.proxy(request),
        methodNames: surface.methodNames,
        callParams: surface.params
    });

    const { service, wallet } = surface;
    if (service !== undefined) {
        app.register(serviceRpcRoutes, {
            prefix: '/service',
            maxBatchSize: options.maxBatchSize,
            sessionAuthValidator: options.sessionAuthValidator,
            service,
            methodNames: surface.methodNames,
            callParams: surface.params
        });
    }

    if (options.walletRpcEnabled) {
        if (wallet === undefined) {
            throw new Error('WALLETS_API_ENABLED is on, but the chain serves no wallet RPC');
        }
        app.register(walletRpcRoutes, {
            prefix: '/wallet',
            maxBatchSize: options.maxBatchSize,
            wallet,
            methodNames: surface.methodNames,
            callParams: surface.params
        });
    }
}

export function serviceRpcRoutes(app: FastifyServer, options: ServiceRpcRoutesOptions): void {
    rpcMetrics(app, options.methodNames);
    app.register(rpcTransport, {
        path: '/',
        role: 'service-rpc',
        maxBatchSize: options.maxBatchSize,
        preHandler: [
            options.sessionAuthValidator.buildSyncHook({
                targets: [{ type: 'service' }]
            })
        ],
        cors: false,
        callParams: options.callParams,
        execute: async (request) => options.service(request).handle(request.body)
    });
}

export function walletRpcRoutes(app: FastifyServer, options: WalletRpcRoutesOptions): void {
    rpcMetrics(app, options.methodNames);
    app.register(rpcTransport, {
        path: '/:token',
        role: 'wallet-rpc',
        maxBatchSize: options.maxBatchSize,
        preHandler: [],
        cors: {
            origin: '*',
            allowedHeaders: ['Content-Type', 'Authorization'],
            credentials: true
        },
        callParams: options.callParams,
        schema: {
            params: tokenParamSchema,
            body: rpcRequestSchemaOf(options.callParams)
        },
        execute: async (request) => {
            const { token } = request.params as z.infer<typeof tokenParamSchema>;
            const user = await request.repos.users.getByWalletToken(token);
            if (!user) throw new UnauthorizedRpcError('Invalid wallet RPC token');

            const response = await options.wallet(request, user).handle(request.body);

            const method = rpcRequestSchema.safeParse(request.body).data?.method;
            if (method) request.log.debug({ method, response }, 'Wallet RPC response');
            return response;
        }
    });
}
