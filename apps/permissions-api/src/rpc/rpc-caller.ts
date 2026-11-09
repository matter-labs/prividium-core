import { hasSystemPermission } from '@repo/access-control';
import type { ChainAddress, RpcCaller } from '@repo/api-kit';
import type { Repositories } from '#db/index';
import type { AuthData } from '#middleware/auth-data';
import { AuthenticationRequiredRpcError } from './errors';
import type { RpcContext } from './rpc-service';

export type CallerRpcContext = RpcContext & { authorizer: RpcCaller };

export class SessionRpcCaller implements RpcCaller {
    protected readonly auth: AuthData;
    protected readonly repos: Repositories;
    private walletList: Promise<ChainAddress[]> | undefined;

    constructor(auth: AuthData, repos: Repositories) {
        this.auth = auth;
        this.repos = repos;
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
}
