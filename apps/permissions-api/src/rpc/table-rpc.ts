import type { AskNode, CheckedRpcMethod, RpcMethodTable } from '@repo/api-kit';
import { actorLogContext } from '#utils/actor-log-context';
import type { ChainRpc } from './chain-rpc';
import { ForbiddenRpcError } from './errors';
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

// A hook reaches the node only through the entry's own forward, so it passes the same access check.
function askNode(
    forward: MethodHandler<CallerRpcContext, ParamsSchema>,
    context: CallerRpcContext,
    method: string,
    id: number | string
): AskNode {
    return async (params) => {
        const reply = await forward.handle(context, method, params, id);
        return 'error' in reply ? { error: reply.error } : { result: reply.result };
    };
}

function forwardAsSent(
    name: string,
    { access, params = sentParams, allows, answer, result: visible }: CheckedRpcMethod
): MethodHandler<CallerRpcContext, ParamsSchema> {
    const forward = access === 'public' ? openToPublic(name, params) : unrestricted(name, params);
    return {
        ...forward,
        async handle(context, method, params, id) {
            if (access === 'authenticated') {
                await context.authorizer.ensureUserExists();
            }
            if (allows !== undefined && !(await allows(params, context.authorizer))) {
                throw new ForbiddenRpcError();
            }
            const response =
                answer === undefined
                    ? await forward.handle(context, method, params, id)
                    : {
                          jsonrpc: '2.0' as const,
                          id,
                          ...(await answer(
                              params,
                              context.authorizer,
                              askNode(forward, context, method, id),
                              context.logger
                          ))
                      };
            return visible !== undefined && 'result' in response
                ? { ...response, result: await visible(response.result, context.authorizer, context.logger) }
                : response;
        }
    };
}

export function tableRpc(table: RpcMethodTable): ChainRpc {
    const handlers = Object.entries(table).map(([name, entry]) => {
        if (entry === 'refused') {
            return forbiddenMethod(name);
        }
        return forwardAsSent(name, typeof entry === 'string' ? { access: entry } : entry);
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
                    authorizer: new SessionRpcCaller(request.auth, request.repos),
                    logger: request.log.child({ role: 'rpc', actor: actorLogContext(request) })
                })
        };
    };
}
