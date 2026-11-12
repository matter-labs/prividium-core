import {
    type AskNode,
    type CheckedRpcMethod,
    checkedMethod,
    type RpcMethodTable,
    type TransactionAction
} from '@repo/api-kit';
import { actorLogContext } from '#utils/actor-log-context';
import type { ChainRpc } from './chain-rpc';
import { ForbiddenRpcError, WrongArguments } from './errors';
import { forbiddenMethod } from './generic-handlers/forbidden-method';
import { openToPublic } from './generic-handlers/open-to-public';
import { unrestricted } from './generic-handlers/unrestricted';
import { rpcParamsSchema } from './json-rpc';
import { NodeRpcClient } from './node-rpc';
import type { ParamsSchema } from './params-schemas';
import { SessionRpcCaller } from './rpc-caller';
import { type MethodHandler, RpcCallHandler, type RpcContext } from './rpc-service';

type TableRpcContext = RpcContext & { authorizer: SessionRpcCaller };

// Positional, named or absent, as the client sent them: a node with named params refuses a list.
const sentParams = rpcParamsSchema.optional();

async function assertMayDoAll(
    caller: SessionRpcCaller,
    actions: readonly TransactionAction[] | undefined,
    method: string
): Promise<void> {
    if (actions === undefined || actions.length === 0) {
        throw new WrongArguments('Unsupported transaction');
    }
    for (const entry of actions) {
        const decision = await caller.checkAction(entry, method);
        if (!decision.authorized) {
            throw new ForbiddenRpcError(undefined, decision.reason, undefined, decision.ruleId);
        }
    }
}

// A hook reaches the node only through the entry's own forward, so it passes the same access check.
function askNode(
    forward: MethodHandler<TableRpcContext, ParamsSchema>,
    context: TableRpcContext,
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
    { access, params: schema = sentParams, allows, actions, answer, result: visible }: CheckedRpcMethod
): MethodHandler<TableRpcContext, ParamsSchema> {
    const forward = access === 'public' ? openToPublic(name, schema) : unrestricted(name, schema);
    return {
        ...forward,
        // The entry's schema runs after the access check, so a caller who may not call the method cannot make
        // the API decode what it sent.
        paramsSchema: sentParams,
        async handle(context, method, sent, id) {
            if (access === 'authenticated') {
                await context.authorizer.ensureUserExists();
            }
            const parsed = schema.safeParse(sent);
            if (!parsed.success) {
                throw new WrongArguments();
            }
            const params = parsed.data;
            if (allows !== undefined && !(await allows(params, context.authorizer))) {
                throw new ForbiddenRpcError();
            }
            if (actions !== undefined) {
                await assertMayDoAll(context.authorizer, actions(params), method);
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
        return forwardAsSent(name, typeof entry === 'string' ? checkedMethod({ access: entry }) : entry);
    });
    // As on EVM, full sequencer access skips every refusal and hook of the table.
    const fullAccessHandlers = Object.keys(table).map((name) => unrestricted(name, sentParams));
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
            proxy: async (request) => {
                const authorizer = new SessionRpcCaller(request.auth, request.repos, services.methodAuthService);
                return new RpcCallHandler<TableRpcContext>(
                    (await authorizer.hasFullSequencerAccess()) ? fullAccessHandlers : handlers,
                    {
                        maxBatchSize: services.maxBatchSize,
                        callParams: rpcParamsSchema,
                        targetRpc: new NodeRpcClient(services.nodeUrl),
                        authorizer,
                        logger: request.log.child({ role: 'rpc', actor: actorLogContext(request) })
                    }
                );
            }
        };
    };
}
