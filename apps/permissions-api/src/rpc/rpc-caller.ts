import { hasSystemPermission } from '@repo/access-control';
import { type ChainAddress, chainAddressListIncludes, type RpcCaller, type TransactionAction } from '@repo/api-kit';
import type { Repositories } from '#db/index';
import type { AuthData } from '#middleware/auth-data';
import type { User } from '#repositories/users-repository';
import type { AuthorizationResult, MethodAuthorizer } from '#services/authorization-service';
import { AuthenticationRequiredRpcError } from './errors';
import type { RpcContext } from './rpc-service';

export type CallerRpcContext = RpcContext & { authorizer: RpcCaller };

export class SessionRpcCaller implements RpcCaller {
    protected readonly auth: AuthData;
    protected readonly repos: Repositories;
    protected readonly methodAuthService: MethodAuthorizer;
    private walletList: Promise<ChainAddress[]> | undefined;

    constructor(auth: AuthData, repos: Repositories, methodAuthService: MethodAuthorizer) {
        this.auth = auth;
        this.repos = repos;
        this.methodAuthService = methodAuthService;
    }

    async ensureUserExists(): Promise<void> {
        await this.auth.dispatch(
            {
                // If user, tenant or m2m_app no-op. Otherwise, error.
                user: () => {},
                tenant: () => {},
                m2m_app: () => {}
            },
            new AuthenticationRequiredRpcError(
                `Invalid authentication type. Expected user, tenant or m2m_app, found ${this.auth.type}`
            )
        );
    }

    hasFullReadAccess(): Promise<boolean> {
        return this.auth.dispatch(
            {
                user: () => this.auth.permix().check('sequencer', 'fullReadAccess'),
                m2m_app: () => this.auth.permix().check('sequencer', 'fullReadAccess'),
                tenant: () => false,
                service: () => false,
                anonymous: () => false
            },
            new AuthenticationRequiredRpcError(`Invalid authentication type: ${this.auth.type}`)
        );
    }

    // A batch's calls run at once, so they share the lookup in flight; a failed one is tried again.
    wallets(): Promise<ChainAddress[]> {
        this.walletList ??= this.lookUpWallets().catch((error: unknown) => {
            this.walletList = undefined;
            throw error;
        });
        return this.walletList;
    }

    private lookUpWallets(): Promise<ChainAddress[]> {
        return this.auth.dispatch(
            {
                user: () => Promise.resolve(this.auth.currentUser().wallets.map((w) => w.walletAddress)),
                tenant: () => this.repos.tenants.allAssociatedWallets(this.auth.currentTenant().id),
                m2m_app: async () => {
                    if (!hasSystemPermission(this.auth.currentM2mApp(), 'org_rpc_access')) {
                        return [];
                    }

                    return this.repos.m2mApps.findAllWalletAddressesForApp(this.auth.currentM2mApp().id);
                }
            },
            new AuthenticationRequiredRpcError(
                `Invalid authentication type. Expected user, tenant or m2m_app, found ${this.auth.type}`
            )
        );
    }

    hasFullSequencerAccess(): Promise<boolean> {
        return this.auth.dispatch(
            {
                user: () => {
                    return this.auth.permix().check('sequencer', 'fullAccess');
                },
                m2m_app: () => this.auth.permix().check('sequencer', 'fullAccess'),
                tenant: () => this.auth.permix().check('sequencer', 'fullAccess'),
                service: () => false,
                anonymous: () => false
            },
            new AuthenticationRequiredRpcError(`Invalid authentication type: ${this.auth.type}`)
        );
    }

    checkAction(entry: TransactionAction, rpcMethod: string): Promise<AuthorizationResult> {
        if (entry.kind === 'sender') {
            return this.checkWallet(entry.actor);
        }
        const request = {
            actor: entry.actor,
            target: entry.target,
            action: entry.action,
            payload: entry.payload,
            accessTypeCheck: entry.access,
            rpcMethod
        };
        return this.auth.dispatch(
            {
                user: () => this.methodAuthService.checkActionForUser({ ...request, user: this.auth.currentUser() }),
                tenant: () => this.methodAuthService.checkActionForTenant(this.auth.currentTenant().id, request),
                m2m_app: () =>
                    this.forAppWallet(entry.actor, (user) =>
                        this.methodAuthService.checkActionForUser({ ...request, user })
                    )
            },
            new AuthenticationRequiredRpcError(
                `Invalid authentication type. Expected user, tenant or m2m_app, found ${this.auth.type}`
            )
        );
    }

    protected async forAppWallet(
        address: ChainAddress,
        decide: (user: User) => Promise<AuthorizationResult>
    ): Promise<AuthorizationResult> {
        const m2mApp = this.auth.currentM2mApp();
        if (!hasSystemPermission(m2mApp, 'org_rpc_access')) {
            return { authorized: false, ruleId: 'm2m.rpc_access_missing' };
        }

        const user = await this.repos.m2mApps.findUserByAddressForApp(m2mApp.id, address);
        if (!user) {
            return { authorized: false, ruleId: 'm2m.user_not_found' };
        }

        return decide(user);
    }

    private async checkWallet(address: ChainAddress): Promise<AuthorizationResult> {
        return chainAddressListIncludes(await this.wallets(), address)
            ? { authorized: true }
            : { authorized: false, ruleId: 'wallet.not_owned_by_user', reason: 'sender is not a wallet of the caller' };
    }
}
