import type { AuthData } from '#middleware/auth-data';
import { AuthenticationRequiredRpcError } from './errors';
import type { RpcContext } from './rpc-service';

export interface RpcCaller {
    ensureUserExists(): Promise<void>;
}

export type CallerRpcContext = RpcContext & { authorizer: RpcCaller };

export class SessionRpcCaller implements RpcCaller {
    protected readonly auth: AuthData;

    constructor(auth: AuthData) {
        this.auth = auth;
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
}
