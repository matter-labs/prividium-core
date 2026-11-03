import { type AdmitDeniedHook, type AuthorizationOverlay, type CoreFacts, createApiServer } from '@repo/api-kit';
import type { Pool } from 'pg';
import { TargetRpc } from '#chains/evm/rpc/target-rpc';
import type { FeatureRuntime } from './build-app';
import { RepositoriesCoreFacts } from './core-facts/repositories-core-facts';
import { type DB, Repositories } from './db';
import { errorHandler } from './error-handler';
import type { UserWithRoles } from './repositories/users-repository';
import { admitRoutes } from './routes/admit-routes';
import { judgeRoutes } from './routes/judge-routes';
import { AdmitService } from './services/admit-service';
import { AuthorizationService, type SequencerAuthorizer } from './services/authorization-service';
import { InMemoryDecisionCache } from './services/decision-cache';
import { JudgeService } from './services/judge-service';
import { TransactionClassifier } from './services/transaction-classifier';
import { UnauthorizedError } from './utils/error-types';
import type { PinoLogger } from './utils/logger';
import { metricsServer } from './utils/metrics';

export type PolicyAppConfig = {
    logger: PinoLogger;
    /** Versions accepted on the request. First entry is the preferred version,
     * advertised on the response when the request's version doesn't match. */
    protocolVersions: string[];
    /** Static bearer token; every request to /admit and /judge must carry
     * `Authorization: Bearer <token>`. Env validation requires POLICY_AUTH_TOKEN
     * whenever POLICY_PORT is set, so it is only absent in tests. */
    authToken?: string;
    /** When true, the authorization service enforces organization isolation on contract calls
     * (org users reach only their org's contracts + zone-level contracts). */
    multiOrgEnabled: boolean;
    allowUmbrellaSystemReads?: boolean;
    /** Chain RPC URL used to classify bare value transfers (eth_getCode on the
     * recipient). A transfer to an EOA runs no code and is allowed without a
     * permission row; a transfer to a contract stays gated. Same URL the main
     * app uses for `chainRpc` (`SEQUENCER_RPC_URL`). */
    targetRpcUrl: string;
    /**
     * When set, admit/judge decisions are cached in-memory (read-through, TTL).
     * Absent disables caching (every call evaluates against the DB). The same
     * tx is evaluated at mempool inclusion and again at block building, so the
     * repeat is a guaranteed hit. Invalidation is TTL-only.
     */
    decisionCache?: { ttlMs: number; maxEntries: number };
    /** Told of every refused `/admit` check. A provider, like the overlays, for the same reason. */
    onAdmitDenied?: (runtime: FeatureRuntime) => AdmitDeniedHook;
    /** Decides `/admit` and `/judge` in place of `core`, which it may delegate to. Absent, `core` decides. */
    sequencerAuthorizerFor?: (
        runtime: FeatureRuntime,
        core: SequencerAuthorizer<UserWithRoles>
    ) => SequencerAuthorizer<unknown>;
    /**
     * A private feature's narrowing stage, consulted after the capability gate
     * allows a transaction. A provider rather than an instance because it reads
     * through the repositories this function builds.
     *
     * Absent leaves behaviour unchanged. Enabled-but-unreachable is a denial, not
     * an allow: see `AdmitService.overlayVerdict`.
     */
    authorizationOverlays?: (context: {
        coreFacts: CoreFacts;
        pool: Pool;
        multiOrgEnabled: boolean;
    }) => readonly AuthorizationOverlay[];
};

/**
 * Builds a separate Fastify app that serves only `/admit` and `/judge` over
 * plain HTTP with bearer-token auth. These routes are invoked
 * exclusively by `zksync-os-server`'s `PolicyClient`.
 *
 * The user-facing routes (admin / user / tenant / public) live on the main
 * `buildApp` listener and use SIWE/JWT auth — the two transport postures
 * don't share a listener.
 */
export function buildPolicyApp(db: DB, config: PolicyAppConfig) {
    const app = createApiServer({ logger: config.logger });

    if (config.authToken !== undefined) {
        const expected = `Bearer ${config.authToken}`;
        app.addHook('preHandler', async (req) => {
            if (req.headers.authorization !== expected) {
                throw new UnauthorizedError();
            }
        });
    }

    const repos = new Repositories(db);
    const coreAuthorizer = new AuthorizationService({
        repos,
        multiOrgEnabled: config.multiOrgEnabled,
        allowUmbrellaSystemReads: config.allowUmbrellaSystemReads
    });
    if (config.multiOrgEnabled && config.allowUmbrellaSystemReads) {
        app.log.warn(
            'ALLOW_UMBRELLA_SYSTEM_READS=true: umbrella-covered calls can inherit access to code-allowlisted optional system-contract reads (currently four L2AssetTracker getters), exposing shared accounting across organizations without method permissions.'
        );
    }
    const transactionClassifier = new TransactionClassifier(new TargetRpc(config.targetRpcUrl, 'zksync-os'));
    const cache = config.decisionCache ? new InMemoryDecisionCache(config.decisionCache) : undefined;
    const runtime: FeatureRuntime = {
        coreFacts: new RepositoriesCoreFacts({ repos, multiOrgEnabled: config.multiOrgEnabled }),
        pool: db.$client,
        metrics: metricsServer,
        logger: config.logger,
        multiOrgEnabled: config.multiOrgEnabled
    };
    const authorizer: SequencerAuthorizer<unknown> =
        config.sequencerAuthorizerFor?.(runtime, coreAuthorizer) ?? coreAuthorizer;
    const overlays = config.authorizationOverlays?.(runtime);
    const onAdmitDenied = config.onAdmitDenied?.(runtime);
    const admitService = new AdmitService({
        authorizer,
        transactionClassifier,
        logger: config.logger.child({ role: 'admit' }),
        protocolVersions: config.protocolVersions,
        cache,
        ...(overlays === undefined ? {} : { overlays })
    });
    const judgeService = new JudgeService({
        authorizer,
        transactionClassifier,
        logger: config.logger.child({ role: 'judge' }),
        protocolVersions: config.protocolVersions,
        cache,
        multiOrgEnabled: config.multiOrgEnabled,
        ...(overlays === undefined ? {} : { overlays })
    });

    app.register(admitRoutes, {
        admitService,
        protocolVersions: config.protocolVersions,
        ...(onAdmitDenied === undefined ? {} : { onAdmitDenied })
    });
    app.register(judgeRoutes, { judgeService, protocolVersions: config.protocolVersions });

    app.setErrorHandler(errorHandler);

    return app;
}

export type PolicyServer = ReturnType<typeof buildPolicyApp>;
