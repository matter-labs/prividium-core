import { ACTOR_TYPES, AUDIT_ACTIONS } from '@repo/access-control';
import type { FastifyRequest, HookHandlerDoneFunction } from 'fastify';
import type { Repositories } from '#db/index';
import type { AuditActionType } from '#db/schema';
import type { ApiKey } from '#repositories/api-keys-repository';
import { API_KEY_PREFIX, API_KEY_RANDOM_LENGTH, type ApiKeyService } from '#services/api-key-service';
import type { AuditLogsService } from '#services/audit-logs-service';
import { m2mApiKeyAuthFailureAudience } from '#services/m2m-audit-service';
import { UnauthorizedError } from '#utils/error-types';
import type { PinoLogger } from '#utils/logger';
import { isPublicIp } from '#utils/public-ip';
import type { SessionType } from '#utils/schemas/auth';
import { AuthData } from './auth-data';

export const API_KEY_HEADER = 'x-api-key';

export type ApiKeyTarget = Extract<SessionType, 'm2m_app' | 'tenant'>;

const LAST_USED_UPDATE_INTERVAL_MS = 1000;
const AUTH_FAILURE_AUDIT_WINDOW_MS = 60_000;
const AUTH_FAILURE_AUDIT_MAX_ENTRIES = 10_000;

const API_KEY_REJECTED = 'API key rejected';
const EXPECTED_API_KEY_FORMAT = `${API_KEY_PREFIX} followed by ${API_KEY_RANDOM_LENGTH} letters or digits (${API_KEY_PREFIX.length + API_KEY_RANDOM_LENGTH} characters)`;

export type ApiKeyAuthErrorData = {
    clientIp?: string;
    keyPrefix?: string;
};

export class ApiKeyAuthError extends UnauthorizedError {
    data: ApiKeyAuthErrorData;
    constructor(message: string, data: ApiKeyAuthErrorData) {
        super(message);
        this.data = data;
    }
}

export class ApiKeyAuthValidator {
    private logger: PinoLogger;
    private apiKeyService: ApiKeyService;
    private repos: Repositories;
    private auditLogsService: AuditLogsService;
    private lastUsedCache = new Map<string, number>(); // keyId -> last update timestamp (ms)
    private authFailureAuditIps = new Set<string>();
    private authFailureAuditKeys = new Set<string>();
    private authFailureAuditWindowStart = 0;

    constructor({
        logger,
        apiKeyService,
        repos,
        auditLogsService
    }: {
        logger: PinoLogger;
        apiKeyService: ApiKeyService;
        repos: Repositories;
        auditLogsService: AuditLogsService;
    }) {
        this.logger = logger;
        this.apiKeyService = apiKeyService;
        this.repos = repos;
        this.auditLogsService = auditLogsService;
    }

    buildHook(target: ApiKeyTarget) {
        return async (request: FastifyRequest) => {
            request.auth = await this.extractAuthDataForTargets(request, [target]);
        };
    }

    buildSyncHook(target: ApiKeyTarget) {
        const hook = this.buildHook(target);
        return (req: FastifyRequest, _res: unknown, done: HookHandlerDoneFunction) => {
            hook(req).then(
                () => done(),
                (e) => done(e)
            );
        };
    }

    async extractTenantAuthData(request: FastifyRequest): Promise<AuthData> {
        return this.extractAuthDataForTargets(request, ['tenant']);
    }

    async extractM2mAppAuthData(request: FastifyRequest): Promise<AuthData> {
        return this.extractAuthDataForTargets(request, ['m2m_app']);
    }

    async extractAuthDataForTargets(request: FastifyRequest, allowedTargets: ApiKeyTarget[]): Promise<AuthData> {
        if (allowedTargets.length === 0) {
            throw this.rejection(request, 'no_allowed_targets');
        }

        const apiKey = await this.extractApiKeyFromHeader(request);
        const apiKeyRecord = await this.findActiveApiKey(request, apiKey);
        const target = this.getApiKeyTarget(request, apiKeyRecord);

        if (!allowedTargets.includes(target)) {
            await this.logAuthFailure(request, this.getTargetConfig(target).validationErrors.invalidKey, {
                reason: 'invalid_api_key',
                apiKeyId: apiKeyRecord.id,
                keyPrefix: apiKeyRecord.keyPrefix,
                [this.getTargetConfig(target).column]: apiKeyRecord[this.getTargetConfig(target).column]!
            });
            throw this.rejection(request, 'invalid_api_key');
        }

        await this.ensureIpAllowed(request, apiKeyRecord, target);
        await this.maybeUpdateLastUsed(apiKeyRecord.id, this.getIp(request));

        return this.createAuthData(request, apiKeyRecord, target);
    }

    private async extractApiKeyFromHeader(request: FastifyRequest): Promise<string> {
        const header = request.headers[API_KEY_HEADER];
        const apiKey = typeof header === 'string' ? header : '';

        if (this.apiKeyService.validateFormat(apiKey)) {
            return apiKey;
        }

        await this.logAuthFailure(request, AUDIT_ACTIONS.API_KEY_AUTH_FAILURE_INVALID_KEY, {
            reason: 'invalid_format'
        });
        // Node joins repeated headers into one comma-separated value.
        if (apiKey.includes(',')) {
            throw this.rejection(request, 'multiple_headers', 'Multiple X-API-Key headers');
        }
        throw this.rejection(
            request,
            'invalid_format',
            `Malformed API key: expected ${EXPECTED_API_KEY_FORMAT}, got ${apiKey.length}`
        );
    }

    private async logAuthFailure(
        request: FastifyRequest,
        actionType: AuditActionType,
        details: { reason: string; apiKeyId?: string; keyPrefix?: string; tenantId?: string; m2mAppId?: string }
    ): Promise<void> {
        const now = Date.now();
        if (now - this.authFailureAuditWindowStart >= AUTH_FAILURE_AUDIT_WINDOW_MS) {
            this.authFailureAuditIps.clear();
            this.authFailureAuditKeys.clear();
            this.authFailureAuditWindowStart = now;
        }
        const samples = details.apiKeyId === undefined ? this.authFailureAuditIps : this.authFailureAuditKeys;
        const sampleKey =
            details.apiKeyId === undefined ? this.getIp(request) : `${details.apiKeyId}:${details.reason}`;
        if (samples.has(sampleKey) || samples.size >= AUTH_FAILURE_AUDIT_MAX_ENTRIES) return;
        samples.add(sampleKey);

        await this.auditLogsService.logSecurityEvent(
            actionType,
            'api-key',
            undefined,
            {
                activeUserId: null,
                activeTenantId: details.tenantId ?? null,
                activeServiceId: null,
                traceId: request.traceId ?? '',
                requestId: request.requestId ?? '',
                actorType: ACTOR_TYPES.ANONYMOUS,
                authSubject: null,
                auditContext: {
                    ipAddress: this.getIp(request),
                    userAgent: request.headers['user-agent']
                }
            },
            {
                reason: details.reason,
                keyPrefix: details.keyPrefix,
                clientIp: this.getIp(request),
                requestPath: request.url,
                requestMethod: request.method,
                m2mAppId: details.m2mAppId
            },
            undefined,
            details.m2mAppId ? await m2mApiKeyAuthFailureAudience(this.repos, details.m2mAppId) : undefined
        );
    }

    private async findActiveApiKey(request: FastifyRequest, apiKey: string) {
        const keyHash = this.apiKeyService.hash(apiKey);
        const apiKeyRecord = await this.repos.apiKeys.findActiveByKeyHash(keyHash);

        if (!apiKeyRecord) {
            await this.logAuthFailure(request, AUDIT_ACTIONS.API_KEY_AUTH_FAILURE_INVALID_KEY, {
                reason: 'not_found_or_inactive',
                keyPrefix: this.apiKeyService.extractPrefix(apiKey)
            });
            throw this.rejection(request, 'not_found_or_inactive');
        }

        return apiKeyRecord;
    }

    private async ensureIpAllowed(request: FastifyRequest, apiKeyRecord: ApiKey, target: ApiKeyTarget) {
        const targetConfig = this.getTargetConfig(target);
        const targetId = apiKeyRecord[targetConfig.column];

        if (!targetId) {
            await this.logAuthFailure(request, targetConfig.validationErrors.invalidKey, {
                reason: 'invalid_api_key',
                apiKeyId: apiKeyRecord.id,
                keyPrefix: apiKeyRecord.keyPrefix
            });
            throw this.rejection(request, 'invalid_api_key');
        }

        const isIpAllowed = await targetConfig.isIpAllowed(targetId, this.getIp(request));
        if (!isIpAllowed) {
            await this.logAuthFailure(request, targetConfig.validationErrors.ipBlocked, {
                reason: 'ip_not_whitelisted',
                apiKeyId: apiKeyRecord.id,
                keyPrefix: apiKeyRecord.keyPrefix,
                [targetConfig.column]: targetId
            });
            throw this.rejection(request, 'ip_not_whitelisted');
        }
    }

    private async maybeUpdateLastUsed(keyId: string, ip: string | null): Promise<void> {
        const now = Date.now();
        const last = this.lastUsedCache.get(keyId);
        if (last !== undefined && now - last < LAST_USED_UPDATE_INTERVAL_MS) {
            return;
        }
        this.lastUsedCache.set(keyId, now);
        await this.repos.apiKeys.updateLastUsed(keyId, ip);
    }

    private getIp(request: FastifyRequest) {
        return request.ip;
    }

    private rejection(request: FastifyRequest, reason: string, message = API_KEY_REJECTED): ApiKeyAuthError {
        const sentKey = request.headers[API_KEY_HEADER];
        const keyPrefix =
            typeof sentKey === 'string' && sentKey !== '' ? this.apiKeyService.extractPrefix(sentKey) : undefined;
        const clientIp = this.getIp(request);

        this.logger.warn(
            {
                event: 'api_key.auth_failed',
                reason,
                keyPrefix,
                clientIp,
                'x-forwarded-for': request.headers['x-forwarded-for'],
                requestId: request.requestId,
                traceId: request.traceId
            },
            'API key authentication failed'
        );

        const data: ApiKeyAuthErrorData = {};
        if (isPublicIp(clientIp)) data.clientIp = clientIp;
        if (keyPrefix !== undefined) data.keyPrefix = keyPrefix;
        return new ApiKeyAuthError(message, data);
    }

    private getApiKeyTarget(request: FastifyRequest, apiKeyRecord: ApiKey): ApiKeyTarget {
        if (apiKeyRecord.m2mAppId) {
            return 'm2m_app';
        }

        if (apiKeyRecord.tenantId) {
            return 'tenant';
        }

        throw this.rejection(request, 'invalid_api_key');
    }

    private async createAuthData(
        request: FastifyRequest,
        apiKeyRecord: ApiKey,
        target: ApiKeyTarget
    ): Promise<AuthData> {
        if (target === 'tenant') {
            const tenant = await this.repos.tenants.getByIdWithRoles(apiKeyRecord.tenantId!);
            return new AuthData({
                tenant,
                targetType: target,
                expiresAt: apiKeyRecord.expiresAt,
                authMethod: 'api_key',
                apiKeyId: apiKeyRecord.id
            });
        }

        const m2mApp = await this.repos.m2mApps.getForAuth(apiKeyRecord.m2mAppId!);
        if (m2mApp.ownerOrganizationId !== null) {
            const activeOrgId = await this.repos.organizations.findActiveId(m2mApp.ownerOrganizationId);
            if (activeOrgId === undefined) {
                await this.logAuthFailure(request, this.getTargetConfig(target).validationErrors.invalidKey, {
                    reason: 'organization_deleted',
                    apiKeyId: apiKeyRecord.id,
                    keyPrefix: apiKeyRecord.keyPrefix,
                    m2mAppId: m2mApp.id
                });
                throw this.rejection(request, 'organization_deleted');
            }
        }

        return new AuthData({
            m2mApp,
            targetType: target,
            expiresAt: apiKeyRecord.expiresAt,
            authMethod: 'api_key',
            apiKeyId: apiKeyRecord.id
        });
    }

    private getTargetConfig(target: ApiKeyTarget) {
        const validations = {
            tenant: {
                column: 'tenantId',
                isIpAllowed: (id: string, ip: string) => this.repos.ipWhitelist.isTenantIpAllowed(id, ip),
                validationErrors: {
                    invalidKey: 'tenant.api-key.auth-failure.invalid-key',
                    ipBlocked: 'tenant.api-key.auth-failure.ip-blocked'
                }
            },
            m2m_app: {
                column: 'm2mAppId',
                isIpAllowed: (id: string, ip: string) => this.repos.ipWhitelist.isM2mAppIpAllowed(id, ip),
                validationErrors: {
                    invalidKey: 'm2m-app.api-key.auth-failure.invalid-key',
                    ipBlocked: 'm2m-app.api-key.auth-failure.ip-blocked'
                }
            }
        } satisfies Record<
            ApiKeyTarget,
            {
                column: keyof ApiKey;
                isIpAllowed: (id: string, ip: string) => Promise<boolean>;
                validationErrors: {
                    invalidKey: AuditActionType;
                    ipBlocked: AuditActionType;
                };
            }
        >;

        return validations[target];
    }
}
