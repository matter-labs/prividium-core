import type { RpcMethodTable, TrimmedRpcMethod } from '@repo/api-kit';
import { actorLogContext } from '#utils/actor-log-context';
import type { ChainRpc } from './chain-rpc';
import { forbiddenMethod } from './generic-handlers/forbidden-method';
import { openToPublic } from './generic-handlers/open-to-public';
import { unrestricted } from './generic-handlers/unrestricted';
import { rpcParamsSchema } from './json-rpc';
import { NodeRpcClient } from './node-rpc';
import type { ParamsSchema } from './params-schemas';
import { type CallerRpcContext, SessionRpcCaller } from './rpc-caller';
import { type MethodHandler, RpcCallHandler } from './rpc-service';

// Positional, named or absent, as the client sent them: a node with named params refuses a list.
const sentParams = rpcParamsSchema.optional();

function forwardAsSent(
    name: string,
    access: TrimmedRpcMethod['access'],
    trim?: TrimmedRpcMethod['result']
): MethodHandler<CallerRpcContext, ParamsSchema> {
    const forward = access === 'public' ? openToPublic(name, sentParams) : unrestricted(name, sentParams);
    if (trim === undefined) {
        return forward;
    }
    return {
        ...forward,
        async handle(...call) {
            const response = await forward.handle(...call);
            return 'result' in response ? { ...response, result: trim(response.result) } : response;
        }
    };
}

export function tableRpc(table: RpcMethodTable): ChainRpc {
    const handlers = Object.entries(table).map(([name, entry]) => {
        if (entry === 'refused') {
            return forbiddenMethod(name);
        }
        return typeof entry === 'string' ? forwardAsSent(name, entry) : forwardAsSent(name, entry.access, entry.result);
    });
    const methodNames = new Set(Object.keys(table));
    return (services) => {
        if (services.rpcObserverFor !== undefined || services.authorizerFor !== undefined) {
            throw new Error(
                'A chain served from an RPC method table runs no rpcObserverFor or rpcAuthorizerFor: turn off the feature that supplies it'
            );
        }
        return {
            methodNames,
            params: rpcParamsSchema,
            proxy: async (request) =>
                new RpcCallHandler<CallerRpcContext>(handlers, {
                    maxBatchSize: services.maxBatchSize,
                    targetRpc: new NodeRpcClient(services.nodeUrl),
                    authorizer: new SessionRpcCaller(request.auth),
                    logger: request.log.child({ role: 'rpc', actor: actorLogContext(request) })
                })
        };
    };
}
