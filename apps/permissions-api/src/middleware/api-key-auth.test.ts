import { AUDIT_ACTIONS } from '@repo/access-control';
import { asc } from 'drizzle-orm';
import Fastify from 'fastify';
import pino from 'pino';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, vi } from 'vitest';
import { Repositories } from '#db/index';
import { apiKeysTable, auditLogsTable, m2mApplicationsTable, TargetTypes, tenantsTable } from '#db/schema';
import { ApiKeysRepository } from '#repositories/api-keys-repository';
import { AuditLogsRepository } from '#repositories/audit-logs-repository';
import { IpWhitelistRepository } from '#repositories/ip-whitelist-repository';
import { type Tenant, TenantsRepository } from '#repositories/tenants-repository';
import { UNAUTHORIZED_ERROR_CODE } from '#rpc/constants';
import { rpcErrorHandler } from '#rpc/error-handler';
import { ApiKeyService } from '#services/api-key-service';
import { AuditLogsService } from '#services/audit-logs-service';
import { organizationAuditSummary } from '#services/organization-audit-service';
import { type Fixture, it } from '#test/unit-test-context';
import { API_KEY_HEADER, ApiKeyAuthValidator } from './api-key-auth';

describe('ApiKeyAuthValidator', () => {
    let validator: ApiKeyAuthValidator;
    let apiKeysRepo: ApiKeysRepository;
    let ipWhitelistRepo: IpWhitelistRepository;
    let tenantsRepo: TenantsRepository;
    let auditLogsRepo: AuditLogsRepository;
    let apiKeyService: ApiKeyService;
    let auditLogsService: AuditLogsService;
    let tenant: Tenant;
    let m2mAppId: string;

    const silence = pino({ level: 'silent' });

    beforeEach<Fixture>(async ({ db }) => {
        auditLogsService = new AuditLogsService(new Repositories(db));

        tenantsRepo = new TenantsRepository(db);
        apiKeysRepo = new ApiKeysRepository(db);
        ipWhitelistRepo = new IpWhitelistRepository(db);
        auditLogsRepo = new AuditLogsRepository(db);
        apiKeyService = new ApiKeyService();

        validator = new ApiKeyAuthValidator({
            logger: silence,
            apiKeyService,
            repos: new Repositories(db),
            auditLogsService
        });

        // Create test tenant
        const walletPrivateKey = generatePrivateKey();
        const walletAddress = privateKeyToAddress(walletPrivateKey);
        tenant = await tenantsRepo.create({
            name: 'Test Tenant',
            publicKey: walletAddress,
            defaultRoles: []
        });

        m2mAppId = 'm2m-app-1';
        await db.insert(m2mApplicationsTable).values({
            id: m2mAppId,
            name: 'Test M2M App'
        });
    });

    describe('buildHook - header extraction', () => {
        it('should throw UnauthorizedError when X-API-Key header is missing', async () => {
            const app = Fastify();
            app.addHook('preHandler', validator.buildHook('tenant'));
            app.get('/test', async (_req, reply) => {
                return reply.send({ success: true });
            });

            const response = await app.inject({
                method: 'GET',
                url: '/test',
                headers: {}
            });

            expect(response.statusCode).toEqual(401);
            expect(response.json().message).toBe(
                'Malformed API key: expected priv_sk_ followed by 64 letters or digits (72 characters), got 0'
            );
        });

        it('should throw UnauthorizedError when X-API-Key header is empty', async () => {
            const app = Fastify();
            app.addHook('preHandler', validator.buildHook('tenant'));
            app.get('/test', async (_req, reply) => {
                return reply.send({ success: true });
            });

            const response = await app.inject({
                method: 'GET',
                url: '/test',
                headers: {
                    [API_KEY_HEADER]: ''
                }
            });

            expect(response.statusCode).toEqual(401);
            expect(response.json().message).toBe(
                'Malformed API key: expected priv_sk_ followed by 64 letters or digits (72 characters), got 0'
            );
        });

        it('should throw UnauthorizedError when multiple X-API-Key headers are provided', async () => {
            const app = Fastify();
            app.addHook('preHandler', validator.buildHook('tenant'));
            app.get('/test', async (_req, reply) => {
                return reply.send({ success: true });
            });

            const response = await app.inject({
                method: 'GET',
                url: '/test',
                headers: {
                    [API_KEY_HEADER]: ['key1', 'key2']
                }
            });

            expect(response.statusCode).toEqual(401);
            expect(response.json().message).toBe('Multiple X-API-Key headers');
        });
    });

    describe('buildHook - key format validation', () => {
        it('should throw UnauthorizedError when API key has invalid format', async () => {
            const app = Fastify();
            app.addHook('preHandler', validator.buildHook('tenant'));
            app.get('/test', async (_req, reply) => {
                return reply.send({ success: true });
            });

            const response = await app.inject({
                method: 'GET',
                url: '/test',
                headers: {
                    [API_KEY_HEADER]: 'invalid-key-format'
                }
            });

            expect(response.statusCode).toEqual(401);
            expect(response.json().message).toBe(
                'Malformed API key: expected priv_sk_ followed by 64 letters or digits (72 characters), got 18'
            );
        });

        it('should throw UnauthorizedError when API key has wrong prefix', async () => {
            const app = Fastify();
            app.addHook('preHandler', validator.buildHook('tenant'));
            app.get('/test', async (_req, reply) => {
                return reply.send({ success: true });
            });

            const response = await app.inject({
                method: 'GET',
                url: '/test',
                headers: {
                    // Wrong prefix (should be priv_sk_)
                    [API_KEY_HEADER]: `wrong_sk_${'a'.repeat(64)}`
                }
            });

            expect(response.statusCode).toEqual(401);
            expect(response.json().message).toBe(
                'Malformed API key: expected priv_sk_ followed by 64 letters or digits (72 characters), got 73'
            );
        });

        it('should throw UnauthorizedError when API key is too short', async () => {
            const app = Fastify();
            app.addHook('preHandler', validator.buildHook('tenant'));
            app.get('/test', async (_req, reply) => {
                return reply.send({ success: true });
            });

            const response = await app.inject({
                method: 'GET',
                url: '/test',
                headers: {
                    [API_KEY_HEADER]: 'priv_sk_tooshort'
                }
            });

            expect(response.statusCode).toEqual(401);
            expect(response.json().message).toBe(
                'Malformed API key: expected priv_sk_ followed by 64 letters or digits (72 characters), got 16'
            );
        });
    });

    describe('buildHook - key lookup', () => {
        it('should throw UnauthorizedError when API key is not found in database', async () => {
            const app = Fastify();
            app.addHook('preHandler', validator.buildHook('tenant'));
            app.get('/test', async (_req, reply) => {
                return reply.send({ success: true });
            });

            // Valid format but not in database
            const validFormatKey = `priv_sk_${'a'.repeat(64)}`;

            const response = await app.inject({
                method: 'GET',
                url: '/test',
                headers: {
                    [API_KEY_HEADER]: validFormatKey
                }
            });

            expect(response.statusCode).toEqual(401);
            expect(response.json().message).toBe('API key rejected');
        });

        it('should throw UnauthorizedError when API key is revoked', async () => {
            // Create and revoke an API key
            const generated = apiKeyService.generate();
            const apiKey = await apiKeysRepo.create({
                tenantId: tenant.id,
                name: 'Revoked Key',
                keyHash: generated.keyHash,
                keyPrefix: generated.keyPrefix,
                expiresAt: new Date(Date.now() + 86400000) // 1 day from now
            });

            // Revoke the key
            await apiKeysRepo.revoke(apiKey.id, tenant.id);

            const app = Fastify();
            app.addHook('preHandler', validator.buildHook('tenant'));
            app.get('/test', async (_req, reply) => {
                return reply.send({ success: true });
            });

            const response = await app.inject({
                method: 'GET',
                url: '/test',
                headers: {
                    [API_KEY_HEADER]: generated.fullKey
                }
            });

            expect(response.statusCode).toEqual(401);
            expect(response.json().message).toBe('API key rejected');
        });

        it('should treat an expired API key as invalid because it is not active', async ({ db }) => {
            const generated = apiKeyService.generate();

            // We need to insert directly to create an already-expired key
            // since the repository validation prevents creating expired keys
            const yesterday = new Date(Date.now() - 86400000);

            // Insert directly into the database to bypass validation
            await db.insert(apiKeysTable).values({
                tenantId: tenant.id,
                name: 'Expired Key',
                keyHash: generated.keyHash,
                keyPrefix: generated.keyPrefix,
                expiresAt: yesterday
            });

            const app = Fastify();
            app.addHook('preHandler', validator.buildHook('tenant'));
            app.get('/test', async (_req, reply) => {
                return reply.send({ success: true });
            });

            const response = await app.inject({
                method: 'GET',
                url: '/test',
                headers: {
                    [API_KEY_HEADER]: generated.fullKey
                }
            });

            expect(response.statusCode).toEqual(401);
            expect(response.json().message).toBe('API key rejected');
        });

        it('should reject a tenant API key on an m2m_app route', async () => {
            const generated = apiKeyService.generate();
            await apiKeysRepo.create({
                tenantId: tenant.id,
                name: 'Tenant Key',
                keyHash: generated.keyHash,
                keyPrefix: generated.keyPrefix,
                expiresAt: new Date(Date.now() + 86400000)
            });

            await ipWhitelistRepo.create({
                tenantId: tenant.id,
                ipAddress: '127.0.0.1',
                description: 'Tenant IP'
            });

            const app = Fastify();
            app.addHook('preHandler', validator.buildHook('m2m_app'));
            app.get('/test', async (_req, reply) => {
                return reply.send({ success: true });
            });

            const response = await app.inject({
                method: 'GET',
                url: '/test',
                headers: {
                    [API_KEY_HEADER]: generated.fullKey
                }
            });

            expect(response.statusCode).toEqual(401);
            expect(response.json().message).toBe('API key rejected');
        });

        it('should reject an m2m_app API key on a tenant route', async () => {
            const generated = apiKeyService.generate();
            await apiKeysRepo.create({
                m2mAppId,
                name: 'M2M Key',
                keyHash: generated.keyHash,
                keyPrefix: generated.keyPrefix,
                expiresAt: new Date(Date.now() + 86400000)
            });

            await ipWhitelistRepo.create({
                m2mAppId,
                ipAddress: '127.0.0.1',
                description: 'M2M IP'
            });

            const app = Fastify();
            app.addHook('preHandler', validator.buildHook('tenant'));
            app.get('/test', async (_req, reply) => {
                return reply.send({ success: true });
            });

            const response = await app.inject({
                method: 'GET',
                url: '/test',
                headers: {
                    [API_KEY_HEADER]: generated.fullKey
                }
            });

            expect(response.statusCode).toEqual(401);
            expect(response.json().message).toBe('API key rejected');
        });
    });

    describe('buildHook - IP whitelist', () => {
        it('should throw UnauthorizedError when IP is not in whitelist', async () => {
            // Create a valid API key
            const generated = apiKeyService.generate();
            await apiKeysRepo.create({
                tenantId: tenant.id,
                name: 'Test Key',
                keyHash: generated.keyHash,
                keyPrefix: generated.keyPrefix,
                expiresAt: new Date(Date.now() + 86400000)
            });

            // Add a different IP to whitelist
            await ipWhitelistRepo.create({
                tenantId: tenant.id,
                ipAddress: '10.0.0.1',
                description: 'Different IP'
            });

            const app = Fastify();
            app.addHook('preHandler', validator.buildHook('tenant'));
            app.get('/test', async (_req, reply) => {
                return reply.send({ success: true });
            });

            // Request comes from 127.0.0.1 by default in Fastify inject
            const response = await app.inject({
                method: 'GET',
                url: '/test',
                headers: {
                    [API_KEY_HEADER]: generated.fullKey
                }
            });

            // Returns 401 to avoid revealing whether the key is valid when IP is blocked
            expect(response.statusCode).toEqual(401);
            expect(response.json().message).toBe('API key rejected');
        });

        it('should reject when whitelist is empty', async () => {
            // Create a valid API key with no whitelist entries
            const generated = apiKeyService.generate();
            await apiKeysRepo.create({
                tenantId: tenant.id,
                name: 'Test Key',
                keyHash: generated.keyHash,
                keyPrefix: generated.keyPrefix,
                expiresAt: new Date(Date.now() + 86400000)
            });

            const app = Fastify();
            app.addHook('preHandler', validator.buildHook('tenant'));
            app.get('/test', async (_req, reply) => {
                return reply.send({ success: true });
            });

            const response = await app.inject({
                method: 'GET',
                url: '/test',
                headers: {
                    [API_KEY_HEADER]: generated.fullKey
                }
            });

            // Empty whitelist means no IPs are allowed - returns 401 to avoid revealing key validity
            expect(response.statusCode).toEqual(401);
            expect(response.json().message).toBe('API key rejected');
        });

        it('should not use tenant whitelist entries when authenticating an m2m app', async ({ db }) => {
            const generated = apiKeyService.generate();
            await apiKeysRepo.create({
                m2mAppId,
                name: 'M2M Key',
                keyHash: generated.keyHash,
                keyPrefix: generated.keyPrefix,
                expiresAt: new Date(Date.now() + 86400000)
            });

            const shadowTenantPrivateKey = generatePrivateKey();
            const shadowTenantAddress = privateKeyToAddress(shadowTenantPrivateKey);

            await db.insert(tenantsTable).values({
                id: m2mAppId,
                name: 'Shadow Tenant',
                publicKey: shadowTenantAddress
            });

            await ipWhitelistRepo.create({
                tenantId: m2mAppId,
                ipAddress: '127.0.0.1',
                description: 'Tenant whitelist entry with matching id'
            });

            const app = Fastify();
            app.addHook('preHandler', validator.buildHook('m2m_app'));
            app.get('/test', async (_req, reply) => {
                return reply.send({ success: true });
            });

            const response = await app.inject({
                method: 'GET',
                url: '/test',
                headers: {
                    [API_KEY_HEADER]: generated.fullKey
                }
            });

            expect(response.statusCode).toEqual(401);
            expect(response.json().message).toBe('API key rejected');
        });
    });

    describe('buildHook - successful authentication', () => {
        it('should authenticate successfully with valid API key and whitelisted IP', async () => {
            // Create a valid API key
            const generated = apiKeyService.generate();
            await apiKeysRepo.create({
                tenantId: tenant.id,
                name: 'Test Key',
                keyHash: generated.keyHash,
                keyPrefix: generated.keyPrefix,
                expiresAt: new Date(Date.now() + 86400000)
            });

            // Add the request IP to whitelist (127.0.0.1 is default for Fastify inject)
            await ipWhitelistRepo.create({
                tenantId: tenant.id,
                ipAddress: '127.0.0.1',
                description: 'Test IP'
            });

            const app = Fastify();
            app.addHook('preHandler', validator.buildHook('tenant'));
            app.get('/test', async (req, reply) => {
                const currentTenant = req.auth.currentTenant();
                return reply.send({
                    tenantId: currentTenant.id,
                    tenantName: currentTenant.name,
                    type: req.auth.type,
                    authMethod: req.auth.authMethod,
                    isApiKeyAuth: req.auth.isApiKeyAuth,
                    isSessionAuth: req.auth.isSessionAuth
                });
            });

            const response = await app.inject({
                method: 'GET',
                url: '/test',
                headers: {
                    [API_KEY_HEADER]: generated.fullKey
                }
            });

            expect(response.statusCode).toEqual(200);
            const body = response.json();
            expect(body.tenantId).toEqual(tenant.id);
            expect(body.tenantName).toEqual('Test Tenant');
            expect(body.type).toBe(TargetTypes.enum.tenant);
            expect(body.authMethod).toBe('api_key');
            expect(body.isApiKeyAuth).toBe(true);
            expect(body.isSessionAuth).toBe(false);
        });

        it('should authenticate an m2m app with a valid API key and whitelisted IP', async () => {
            const generated = apiKeyService.generate();
            await apiKeysRepo.create({
                m2mAppId,
                name: 'M2M Key',
                keyHash: generated.keyHash,
                keyPrefix: generated.keyPrefix,
                expiresAt: new Date(Date.now() + 86400000)
            });

            await ipWhitelistRepo.create({
                m2mAppId,
                ipAddress: '127.0.0.1',
                description: 'Test IP'
            });

            const app = Fastify();
            app.addHook('preHandler', validator.buildHook('m2m_app'));
            app.get('/test', async (req, reply) => {
                const currentM2mApp = req.auth.currentM2mApp();
                return reply.send({
                    m2mAppId: currentM2mApp.id,
                    m2mAppName: currentM2mApp.name,
                    type: req.auth.type,
                    authMethod: req.auth.authMethod
                });
            });

            const response = await app.inject({
                method: 'GET',
                url: '/test',
                headers: {
                    [API_KEY_HEADER]: generated.fullKey
                }
            });

            expect(response.statusCode).toEqual(200);
            expect(response.json()).toEqual({
                m2mAppId,
                m2mAppName: 'Test M2M App',
                type: 'm2m_app',
                authMethod: 'api_key'
            });
        });

        it('should provide access to currentApiKeyId()', async () => {
            const generated = apiKeyService.generate();
            const createdKey = await apiKeysRepo.create({
                tenantId: tenant.id,
                name: 'Test Key',
                keyHash: generated.keyHash,
                keyPrefix: generated.keyPrefix,
                expiresAt: new Date(Date.now() + 86400000)
            });

            await ipWhitelistRepo.create({
                tenantId: tenant.id,
                ipAddress: '127.0.0.1',
                description: 'Test IP'
            });

            const app = Fastify();
            app.addHook('preHandler', validator.buildHook('tenant'));
            app.get('/test', async (req, reply) => {
                return reply.send({
                    apiKeyId: req.auth.currentApiKeyId()
                });
            });

            const response = await app.inject({
                method: 'GET',
                url: '/test',
                headers: {
                    [API_KEY_HEADER]: generated.fullKey
                }
            });

            expect(response.statusCode).toEqual(200);
            expect(response.json().apiKeyId).toEqual(createdKey.id);
        });

        it('should update lastUsed tracking on successful auth', async () => {
            const generated = apiKeyService.generate();
            const createdKey = await apiKeysRepo.create({
                tenantId: tenant.id,
                name: 'Test Key',
                keyHash: generated.keyHash,
                keyPrefix: generated.keyPrefix,
                expiresAt: new Date(Date.now() + 86400000)
            });

            await ipWhitelistRepo.create({
                tenantId: tenant.id,
                ipAddress: '127.0.0.1',
                description: 'Test IP'
            });

            // Verify lastUsedAt is initially null
            const keyBefore = await apiKeysRepo.getByIdForTenant(createdKey.id, tenant.id);
            expect(keyBefore.lastUsedAt).toBeNull();

            const app = Fastify();
            app.addHook('preHandler', validator.buildHook('tenant'));
            app.get('/test', async (_req, reply) => {
                return reply.send({ success: true });
            });

            const response = await app.inject({
                method: 'GET',
                url: '/test',
                headers: {
                    [API_KEY_HEADER]: generated.fullKey
                }
            });

            expect(response.statusCode).toEqual(200);

            // Verify lastUsedAt is now set
            const keyAfter = await apiKeysRepo.getByIdForTenant(createdKey.id, tenant.id);
            expect(keyAfter.lastUsedAt).not.toBeNull();
            expect(keyAfter.lastUsedIp).toBe('127.0.0.1');
        });

        it('should debounce lastUsed updates — skip DB write within 1 second', async () => {
            const generated = apiKeyService.generate();
            const createdKey = await apiKeysRepo.create({
                tenantId: tenant.id,
                name: 'Test Key',
                keyHash: generated.keyHash,
                keyPrefix: generated.keyPrefix,
                expiresAt: new Date(Date.now() + 86400000)
            });

            await ipWhitelistRepo.create({
                tenantId: tenant.id,
                ipAddress: '127.0.0.1',
                description: 'Test IP'
            });

            const app = Fastify();
            app.addHook('preHandler', validator.buildHook('tenant'));
            app.get('/test', async (_req, reply) => reply.send({ success: true }));

            // First request — should write lastUsedAt
            await app.inject({ method: 'GET', url: '/test', headers: { [API_KEY_HEADER]: generated.fullKey } });
            const afterFirst = await apiKeysRepo.getByIdForTenant(createdKey.id, tenant.id);
            expect(afterFirst.lastUsedAt).not.toBeNull();
            const firstTimestamp = afterFirst.lastUsedAt!.getTime();

            // Second request immediately after — should be debounced (no DB write)
            await app.inject({ method: 'GET', url: '/test', headers: { [API_KEY_HEADER]: generated.fullKey } });
            const afterSecond = await apiKeysRepo.getByIdForTenant(createdKey.id, tenant.id);
            expect(afterSecond.lastUsedAt!.getTime()).toEqual(firstTimestamp);
        });

        it('should write lastUsed again after debounce interval expires', async () => {
            const generated = apiKeyService.generate();
            const createdKey = await apiKeysRepo.create({
                tenantId: tenant.id,
                name: 'Test Key',
                keyHash: generated.keyHash,
                keyPrefix: generated.keyPrefix,
                expiresAt: new Date(Date.now() + 86400000)
            });

            await ipWhitelistRepo.create({
                tenantId: tenant.id,
                ipAddress: '127.0.0.1',
                description: 'Test IP'
            });

            const app = Fastify();
            app.addHook('preHandler', validator.buildHook('tenant'));
            app.get('/test', async (_req, reply) => reply.send({ success: true }));

            // First request — writes lastUsedAt
            await app.inject({ method: 'GET', url: '/test', headers: { [API_KEY_HEADER]: generated.fullKey } });
            const afterFirst = await apiKeysRepo.getByIdForTenant(createdKey.id, tenant.id);
            const firstTimestamp = afterFirst.lastUsedAt!.getTime();

            // Backdate the cache entry to simulate the debounce interval having elapsed
            // biome-ignore lint/complexity/useLiteralKeys: accessing private field for test
            validator['lastUsedCache'].set(createdKey.id, Date.now() - 2000);

            // Third request after cache expiry — should write again
            await app.inject({ method: 'GET', url: '/test', headers: { [API_KEY_HEADER]: generated.fullKey } });
            const afterThird = await apiKeysRepo.getByIdForTenant(createdKey.id, tenant.id);
            expect(afterThird.lastUsedAt!.getTime()).toBeGreaterThan(firstTimestamp);
        });

        it('should not create auth failure audit logs for successful authentication', async () => {
            const generated = apiKeyService.generate();
            await apiKeysRepo.create({
                tenantId: tenant.id,
                name: 'Test Key',
                keyHash: generated.keyHash,
                keyPrefix: generated.keyPrefix,
                expiresAt: new Date(Date.now() + 86400000)
            });

            await ipWhitelistRepo.create({
                tenantId: tenant.id,
                ipAddress: '127.0.0.1',
                description: 'Test IP'
            });

            const app = Fastify();
            app.addHook('preHandler', validator.buildHook('tenant'));
            app.get('/test', async (_req, reply) => {
                return reply.send({ success: true });
            });

            const response = await app.inject({
                method: 'GET',
                url: '/test',
                headers: {
                    [API_KEY_HEADER]: generated.fullKey
                }
            });

            expect(response.statusCode).toEqual(200);

            const invalidKeyLogs = await auditLogsRepo.findPaginated(
                { actionType: 'api-key.auth-failure.invalid-key' },
                { limit: 10, offset: 0 }
            );
            const tenantInvalidKeyLogs = await auditLogsRepo.findPaginated(
                { actionType: 'tenant.api-key.auth-failure.invalid-key' },
                { limit: 10, offset: 0 }
            );
            const ipBlockedLogs = await auditLogsRepo.findPaginated(
                { actionType: 'tenant.api-key.auth-failure.ip-blocked' },
                { limit: 10, offset: 0 }
            );

            expect(invalidKeyLogs.items.length).toBe(0);
            expect(tenantInvalidKeyLogs.items.length).toBe(0);
            expect(ipBlockedLogs.items.length).toBe(0);
        });
    });

    describe('direct auth extraction methods', () => {
        it('should authenticate a tenant request through extractTenantAuthData()', async () => {
            const generated = apiKeyService.generate();
            await apiKeysRepo.create({
                tenantId: tenant.id,
                name: 'Tenant Key',
                keyHash: generated.keyHash,
                keyPrefix: generated.keyPrefix,
                expiresAt: new Date(Date.now() + 86400000)
            });

            await ipWhitelistRepo.create({
                tenantId: tenant.id,
                ipAddress: '127.0.0.1',
                description: 'Tenant IP'
            });

            const app = Fastify();
            app.get('/test', async (req, reply) => {
                const auth = await validator.extractTenantAuthData(req);
                return reply.send({
                    tenantId: auth.currentTenant().id,
                    type: auth.type,
                    authMethod: auth.authMethod
                });
            });

            const response = await app.inject({
                method: 'GET',
                url: '/test',
                headers: {
                    [API_KEY_HEADER]: generated.fullKey
                }
            });

            expect(response.statusCode).toEqual(200);
            expect(response.json()).toEqual({
                tenantId: tenant.id,
                type: TargetTypes.enum.tenant,
                authMethod: 'api_key'
            });
        });

        it('should authenticate an m2m app request through extractM2mAppAuthData()', async () => {
            const generated = apiKeyService.generate();
            await apiKeysRepo.create({
                m2mAppId,
                name: 'M2M Key',
                keyHash: generated.keyHash,
                keyPrefix: generated.keyPrefix,
                expiresAt: new Date(Date.now() + 86400000)
            });

            await ipWhitelistRepo.create({
                m2mAppId,
                ipAddress: '127.0.0.1',
                description: 'M2M IP'
            });

            const app = Fastify();
            app.get('/test', async (req, reply) => {
                const auth = await validator.extractM2mAppAuthData(req);
                return reply.send({
                    m2mAppId: auth.currentM2mApp().id,
                    type: auth.type,
                    authMethod: auth.authMethod
                });
            });

            const response = await app.inject({
                method: 'GET',
                url: '/test',
                headers: {
                    [API_KEY_HEADER]: generated.fullKey
                }
            });

            expect(response.statusCode).toEqual(200);
            expect(response.json()).toEqual({
                m2mAppId,
                type: 'm2m_app',
                authMethod: 'api_key'
            });
        });
    });

    describe('buildSyncHook', () => {
        it('should work as a synchronous hook wrapper', async () => {
            const generated = apiKeyService.generate();
            await apiKeysRepo.create({
                tenantId: tenant.id,
                name: 'Test Key',
                keyHash: generated.keyHash,
                keyPrefix: generated.keyPrefix,
                expiresAt: new Date(Date.now() + 86400000)
            });

            await ipWhitelistRepo.create({
                tenantId: tenant.id,
                ipAddress: '127.0.0.1',
                description: 'Test IP'
            });

            const app = Fastify();
            app.addHook('preHandler', validator.buildSyncHook('tenant'));
            app.get('/test', async (req, reply) => {
                return reply.send({
                    tenantId: req.auth.currentTenant().id,
                    authMethod: req.auth.authMethod
                });
            });

            const response = await app.inject({
                method: 'GET',
                url: '/test',
                headers: {
                    [API_KEY_HEADER]: generated.fullKey
                }
            });

            expect(response.statusCode).toEqual(200);
            const body = response.json();
            expect(body.tenantId).toEqual(tenant.id);
            expect(body.authMethod).toBe('api_key');
        });

        it('should work as a synchronous hook wrapper for m2m_app', async () => {
            const generated = apiKeyService.generate();
            await apiKeysRepo.create({
                m2mAppId,
                name: 'M2M Key',
                keyHash: generated.keyHash,
                keyPrefix: generated.keyPrefix,
                expiresAt: new Date(Date.now() + 86400000)
            });

            await ipWhitelistRepo.create({
                m2mAppId,
                ipAddress: '127.0.0.1',
                description: 'M2M IP'
            });

            const app = Fastify();
            app.addHook('preHandler', validator.buildSyncHook('m2m_app'));
            app.get('/test', async (req, reply) => {
                return reply.send({
                    m2mAppId: req.auth.currentM2mApp().id,
                    authMethod: req.auth.authMethod
                });
            });

            const response = await app.inject({
                method: 'GET',
                url: '/test',
                headers: {
                    [API_KEY_HEADER]: generated.fullKey
                }
            });

            expect(response.statusCode).toEqual(200);
            expect(response.json()).toEqual({
                m2mAppId,
                authMethod: 'api_key'
            });
        });

        it('should propagate errors through the sync hook', async () => {
            const app = Fastify();
            app.addHook('preHandler', validator.buildSyncHook('tenant'));
            app.get('/test', async (_req, reply) => {
                return reply.send({ success: true });
            });

            const response = await app.inject({
                method: 'GET',
                url: '/test',
                headers: {
                    [API_KEY_HEADER]: 'invalid'
                }
            });

            expect(response.statusCode).toEqual(401);
        });
    });

    describe('audit logging', () => {
        afterEach(() => vi.restoreAllMocks());

        it('samples recognized keys and failure reasons independently of junk from the same IP', async () => {
            const now = Date.now();
            const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
            const keys = [apiKeyService.generate(), apiKeyService.generate()];
            for (const key of keys) {
                await apiKeysRepo.create({
                    m2mAppId,
                    name: 'Audit sampling key',
                    keyHash: key.keyHash,
                    keyPrefix: key.keyPrefix,
                    expiresAt: new Date(now + 86400000)
                });
            }
            const app = Fastify();
            app.get('/m2m', { preHandler: validator.buildHook('m2m_app') }, async () => ({ ok: true }));
            app.get('/tenant', { preHandler: validator.buildHook('tenant') }, async () => ({ ok: true }));
            const call = (key: string, url = '/m2m', remoteAddress = '192.0.2.1') =>
                app.inject({ url, remoteAddress, headers: { [API_KEY_HEADER]: key } });
            const count = async (
                actionType: 'm2m-app.api-key.auth-failure.ip-blocked' | 'm2m-app.api-key.auth-failure.invalid-key'
            ) => (await auditLogsRepo.findPaginated({ actionType }, { limit: 100, offset: 0 })).items.length;
            try {
                expect((await call('invalid')).statusCode).toBe(401);
                for (const key of keys) {
                    expect((await call(key.fullKey)).statusCode).toBe(401);
                    expect((await call(key.fullKey, '/tenant')).statusCode).toBe(401);
                    expect((await call(key.fullKey, '/m2m', '192.0.2.2')).statusCode).toBe(401);
                    expect((await call(key.fullKey, '/tenant', '192.0.2.2')).statusCode).toBe(401);
                }
                expect(await count('m2m-app.api-key.auth-failure.ip-blocked')).toBe(2);
                expect(await count('m2m-app.api-key.auth-failure.invalid-key')).toBe(2);
                clock.mockReturnValue(now + 60_000);
                expect((await call(keys[0]!.fullKey)).statusCode).toBe(401);
                expect((await call(keys[0]!.fullKey, '/tenant')).statusCode).toBe(401);
                expect(await count('m2m-app.api-key.auth-failure.ip-blocked')).toBe(3);
                expect(await count('m2m-app.api-key.auth-failure.invalid-key')).toBe(3);
            } finally {
                await app.close();
            }
        });

        it('records one failure per IP and window across concurrent attempts and changing keys', async () => {
            const now = Date.now();
            const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
            const app = Fastify();
            app.addHook('preHandler', validator.buildHook('m2m_app'));
            app.get('/test', async () => ({ ok: true }));
            const call = (ip: string, key: string) =>
                app.inject({
                    url: '/test',
                    remoteAddress: ip,
                    headers: { [API_KEY_HEADER]: key }
                });
            try {
                const responses = await Promise.all(
                    Array.from({ length: 20 }, (_, i) =>
                        call('192.0.2.1', i % 2 ? 'invalid' : `priv_sk_${'a'.repeat(64)}`)
                    )
                );
                expect(responses.every((response) => response.statusCode === 401)).toBe(true);
                await call('192.0.2.2', 'invalid');
                let logs = await auditLogsRepo.findPaginated(
                    { actionType: 'api-key.auth-failure.invalid-key' },
                    { limit: 100, offset: 0 }
                );
                expect(logs.items).toHaveLength(2);
                clock.mockReturnValue(now + 60_000);
                await call('192.0.2.1', 'invalid');
                logs = await auditLogsRepo.findPaginated(
                    { actionType: 'api-key.auth-failure.invalid-key' },
                    { limit: 100, offset: 0 }
                );
                expect(logs.items).toHaveLength(3);
            } finally {
                await app.close();
            }
        });

        it('reserves recognized-key audits when the unknown-IP budget is full and resets both budgets', async () => {
            const now = Date.now();
            const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
            const writeAudit = vi.spyOn(auditLogsService, 'logSecurityEvent').mockResolvedValue();
            const key = apiKeyService.generate();
            await apiKeysRepo.create({
                m2mAppId,
                name: 'Audit capacity key',
                keyHash: key.keyHash,
                keyPrefix: key.keyPrefix,
                expiresAt: new Date(now + 86400000)
            });
            const app = Fastify();
            app.get('/test', { preHandler: validator.buildHook('m2m_app') }, async () => ({ ok: true }));
            const call = (ip: string, apiKey = 'invalid') =>
                app.inject({ url: '/test', remoteAddress: ip, headers: { [API_KEY_HEADER]: apiKey } });
            try {
                for (let i = 0; i < 10_001; i++) {
                    expect((await call(`2001:db8::${i.toString(16)}`)).statusCode).toBe(401);
                }
                expect(writeAudit).toHaveBeenCalledTimes(10_000);
                expect((await call('2001:db8::0')).statusCode).toBe(401);
                expect(writeAudit).toHaveBeenCalledTimes(10_000);
                expect((await call('2001:db8::0', key.fullKey)).statusCode).toBe(401);
                expect(writeAudit).toHaveBeenCalledTimes(10_001);
                expect(writeAudit.mock.lastCall?.[0]).toBe('m2m-app.api-key.auth-failure.ip-blocked');
                expect((await call('2001:db8::1', key.fullKey)).statusCode).toBe(401);
                expect(writeAudit).toHaveBeenCalledTimes(10_001);

                clock.mockReturnValue(now + 60_000);
                expect((await call('2001:db8::2710')).statusCode).toBe(401);
                expect((await call('2001:db8::0', key.fullKey)).statusCode).toBe(401);
                expect(writeAudit).toHaveBeenCalledTimes(10_003);
            } finally {
                await app.close();
            }
        });

        it('should create an invalid-format audit log for a missing API key', async () => {
            const app = Fastify();
            app.addHook('preHandler', validator.buildHook('tenant'));
            app.get('/test', async (_req, reply) => {
                return reply.send({ success: true });
            });

            await app.inject({
                method: 'GET',
                url: '/test',
                headers: {}
            });

            const logs = await auditLogsRepo.findPaginated(
                { actionType: 'api-key.auth-failure.invalid-key' },
                { limit: 10, offset: 0 }
            );
            expect(logs.items.length).toBe(1);
            expect(logs.items[0]!.actionDetails).toMatchObject({
                resourceType: 'api-key',
                reason: 'invalid_format',
                requestPath: '/test',
                requestMethod: 'GET'
            });
        });

        it('should create audit log for invalid key format', async () => {
            const app = Fastify();
            app.addHook('preHandler', validator.buildHook('tenant'));
            app.get('/test', async (_req, reply) => {
                return reply.send({ success: true });
            });

            await app.inject({
                method: 'GET',
                url: '/test',
                headers: {
                    [API_KEY_HEADER]: 'invalid-format'
                }
            });

            const logs = await auditLogsRepo.findPaginated(
                { actionType: 'api-key.auth-failure.invalid-key' },
                { limit: 10, offset: 0 }
            );
            expect(logs.items.length).toBe(1);
            expect(logs.items[0]!.actionDetails).toMatchObject({
                resourceType: 'api-key',
                reason: 'invalid_format',
                requestPath: '/test',
                requestMethod: 'GET'
            });
        });

        it('should create audit log for key not found', async () => {
            const app = Fastify();
            app.addHook('preHandler', validator.buildHook('tenant'));
            app.get('/test', async (_req, reply) => {
                return reply.send({ success: true });
            });

            const validFormatKey = `priv_sk_${'a'.repeat(64)}`;

            await app.inject({
                method: 'GET',
                url: '/test',
                headers: {
                    [API_KEY_HEADER]: validFormatKey
                }
            });

            const logs = await auditLogsRepo.findPaginated(
                { actionType: 'api-key.auth-failure.invalid-key' },
                { limit: 10, offset: 0 }
            );
            expect(logs.items.length).toBe(1);
            expect(logs.items[0]!.actionDetails).toMatchObject({
                resourceType: 'api-key',
                reason: 'not_found_or_inactive',
                keyPrefix: 'priv_sk_aaaa',
                requestPath: '/test',
                requestMethod: 'GET'
            });
        });

        it('should use the target-neutral action for a key not found on an m2m_app route', async () => {
            const app = Fastify();
            app.addHook('preHandler', validator.buildHook('m2m_app'));
            app.get('/test', async (_req, reply) => {
                return reply.send({ success: true });
            });

            const validFormatKey = `priv_sk_${'a'.repeat(64)}`;

            await app.inject({
                method: 'GET',
                url: '/test',
                headers: {
                    [API_KEY_HEADER]: validFormatKey
                }
            });

            const logs = await auditLogsRepo.findPaginated(
                { actionType: 'api-key.auth-failure.invalid-key' },
                { limit: 10, offset: 0 }
            );
            expect(logs.items.length).toBe(1);
            expect(logs.items[0]!.actionDetails).toMatchObject({
                resourceType: 'api-key',
                reason: 'not_found_or_inactive',
                keyPrefix: 'priv_sk_aaaa'
            });
        });

        it('should not attribute a key not found to the first allowed target', async () => {
            const app = Fastify();
            app.addHook('preHandler', async (req) => {
                req.auth = await validator.extractAuthDataForTargets(req, ['tenant', 'm2m_app']);
            });
            app.get('/test', async (_req, reply) => {
                return reply.send({ success: true });
            });

            const validFormatKey = `priv_sk_${'a'.repeat(64)}`;

            await app.inject({
                method: 'GET',
                url: '/test',
                headers: {
                    [API_KEY_HEADER]: validFormatKey
                }
            });

            const tenantLogs = await auditLogsRepo.findPaginated(
                { actionType: 'tenant.api-key.auth-failure.invalid-key' },
                { limit: 10, offset: 0 }
            );
            expect(tenantLogs.items.length).toBe(0);

            const logs = await auditLogsRepo.findPaginated(
                { actionType: 'api-key.auth-failure.invalid-key' },
                { limit: 10, offset: 0 }
            );
            expect(logs.items.length).toBe(1);
            expect(logs.items[0]!.actionDetails).toMatchObject({
                resourceType: 'api-key',
                reason: 'not_found_or_inactive',
                keyPrefix: 'priv_sk_aaaa'
            });
        });

        it('should create audit log for IP blocked with tenantId', async () => {
            // Create a valid API key
            const generated = apiKeyService.generate();
            await apiKeysRepo.create({
                tenantId: tenant.id,
                name: 'Test Key',
                keyHash: generated.keyHash,
                keyPrefix: generated.keyPrefix,
                expiresAt: new Date(Date.now() + 86400000)
            });

            // Add a different IP to whitelist
            await ipWhitelistRepo.create({
                tenantId: tenant.id,
                ipAddress: '10.0.0.1',
                description: 'Different IP'
            });

            const app = Fastify();
            app.addHook('preHandler', validator.buildHook('tenant'));
            app.get('/test', async (_req, reply) => {
                return reply.send({ success: true });
            });

            await app.inject({
                method: 'GET',
                url: '/test',
                headers: {
                    [API_KEY_HEADER]: generated.fullKey
                }
            });

            const logs = await auditLogsRepo.findPaginated(
                { actionType: 'tenant.api-key.auth-failure.ip-blocked' },
                { limit: 10, offset: 0 }
            );
            expect(logs.items.length).toBe(1);
            expect(logs.items[0]!.activeTenantId).toBe(tenant.id);
            expect(logs.items[0]!.actionDetails).toMatchObject({
                resourceType: 'api-key',
                reason: 'ip_not_whitelisted',
                keyPrefix: generated.keyPrefix,
                requestPath: '/test',
                requestMethod: 'GET'
            });
        });

        it('should create audit log for m2m app IP blocked with m2mAppId', async () => {
            const generated = apiKeyService.generate();
            await apiKeysRepo.create({
                m2mAppId,
                name: 'M2M Key',
                keyHash: generated.keyHash,
                keyPrefix: generated.keyPrefix,
                expiresAt: new Date(Date.now() + 86400000)
            });

            await ipWhitelistRepo.create({
                m2mAppId,
                ipAddress: '10.0.0.1',
                description: 'Different IP'
            });

            const app = Fastify();
            app.addHook('preHandler', validator.buildHook('m2m_app'));
            app.get('/test', async (_req, reply) => {
                return reply.send({ success: true });
            });

            await app.inject({
                method: 'GET',
                url: '/test',
                headers: {
                    [API_KEY_HEADER]: generated.fullKey
                }
            });

            const logs = await auditLogsRepo.findPaginated(
                { actionType: 'm2m-app.api-key.auth-failure.ip-blocked' },
                { limit: 10, offset: 0 }
            );
            expect(logs.items.length).toBe(1);
            expect(logs.items[0]!.activeTenantId).toBeNull();
            expect(logs.items[0]!.actionDetails).toMatchObject({
                resourceType: 'api-key',
                reason: 'ip_not_whitelisted',
                keyPrefix: generated.keyPrefix,
                requestPath: '/test',
                requestMethod: 'GET',
                m2mAppId
            });
        });

        const requestWithKey = async (target: 'tenant' | 'm2m_app', key: string) => {
            const app = Fastify();
            app.addHook('preHandler', validator.buildHook(target));
            app.get('/test', async (_req, reply) => reply.send({ success: true }));
            return app.inject({ method: 'GET', url: '/test', headers: { [API_KEY_HEADER]: key } });
        };

        const storedAudiences = async (db: Fixture['db']) =>
            (await db.select().from(auditLogsTable).orderBy(asc(auditLogsTable.createdAt))).map((log) => ({
                actionType: log.actionType,
                reason: (log.actionDetails as Record<string, unknown>).reason,
                audience: log.affectedOrganizationIds
            }));

        it('keeps a shared zone credential failure out of every organization', async ({ db }) => {
            const repos = new Repositories(db);
            const linked = await repos.organizations.create({ name: 'Linked', defaultRoles: [] });
            const shared = await repos.m2mApps.create({ name: 'Shared', roles: [], organizationIds: [linked.id] });
            const generated = apiKeyService.generate();
            await apiKeysRepo.create({
                m2mAppId: shared.id,
                name: 'Shared Key',
                keyHash: generated.keyHash,
                keyPrefix: generated.keyPrefix,
                expiresAt: new Date(Date.now() + 86400000)
            });
            await ipWhitelistRepo.create({ m2mAppId: shared.id, ipAddress: '10.0.0.1', description: 'Other' });

            expect((await requestWithKey('m2m_app', generated.fullKey)).statusCode).toBe(401);

            expect(await storedAudiences(db)).toEqual([
                {
                    actionType: AUDIT_ACTIONS.M2M_APP_API_KEY_AUTH_IP_BLOCKED,
                    reason: 'ip_not_whitelisted',
                    audience: []
                }
            ]);
            const page = { limit: 10, offset: 0 };
            expect((await auditLogsRepo.findForOrganization(linked.id, {}, page)).items).toHaveLength(0);
        });

        it('shares an org-owned app failure with its owner only', async ({ db }) => {
            const repos = new Repositories(db);
            const owner = await repos.organizations.create({ name: 'Owner', defaultRoles: [] });
            const peer = await repos.organizations.create({ name: 'Peer', defaultRoles: [] });
            const owned = await repos.m2mApps.createForOrg(owner.id, { name: 'Owned', roles: [] });
            const generated = apiKeyService.generate();
            await apiKeysRepo.create({
                m2mAppId: owned.id,
                name: 'Owned Key',
                keyHash: generated.keyHash,
                keyPrefix: generated.keyPrefix,
                expiresAt: new Date(Date.now() + 86400000)
            });
            await ipWhitelistRepo.create({ m2mAppId: owned.id, ipAddress: '10.0.0.1', description: 'Other' });

            expect((await requestWithKey('m2m_app', generated.fullKey)).statusCode).toBe(401);
            expect((await requestWithKey('tenant', generated.fullKey)).statusCode).toBe(401);

            const page = { limit: 10, offset: 0 };
            const visible = await auditLogsRepo.findForOrganization(
                owner.id,
                { actionType: AUDIT_ACTIONS.M2M_APP_API_KEY_AUTH_IP_BLOCKED },
                page
            );
            expect(visible.items.map((log) => organizationAuditSummary(log, owner.id).actionDetails)).toEqual([
                { resourceType: 'api-key', reason: 'ip_not_whitelisted', clientIp: '127.0.0.1', m2mAppId: owned.id }
            ]);
            expect((await auditLogsRepo.findForOrganization(peer.id, {}, page)).items).toHaveLength(0);

            await repos.organizations.delete(owner.id);
            await ipWhitelistRepo.create({ m2mAppId: owned.id, ipAddress: '127.0.0.1', description: 'Local' });
            expect((await requestWithKey('m2m_app', generated.fullKey)).statusCode).toBe(401);

            expect(await storedAudiences(db)).toEqual([
                {
                    actionType: AUDIT_ACTIONS.M2M_APP_API_KEY_AUTH_IP_BLOCKED,
                    reason: 'ip_not_whitelisted',
                    audience: [owner.id]
                },
                {
                    actionType: AUDIT_ACTIONS.M2M_APP_API_KEY_AUTH_FAILURE_INVALID_KEY,
                    reason: 'invalid_api_key',
                    audience: [owner.id]
                },
                {
                    actionType: AUDIT_ACTIONS.M2M_APP_API_KEY_AUTH_FAILURE_INVALID_KEY,
                    reason: 'organization_deleted',
                    audience: [owner.id]
                }
            ]);
        });

        it.for([
            'not_found_or_inactive',
            'invalid_format'
        ])('keeps %s failures that name no app out of organization audiences', async (reason, { db }) => {
            const key = reason === 'invalid_format' ? 'malformed' : apiKeyService.generate().fullKey;
            expect((await requestWithKey('m2m_app', key)).statusCode).toBe(401);

            expect(await storedAudiences(db)).toEqual([
                {
                    actionType: AUDIT_ACTIONS.API_KEY_AUTH_FAILURE_INVALID_KEY,
                    reason,
                    audience: null
                }
            ]);
        });
    });

    describe('JSON-RPC error body and warn log', () => {
        function rpcApp(rpcValidator: ApiKeyAuthValidator = validator) {
            const app = Fastify();
            app.decorateRequest('rpcRequestId', null);
            app.setErrorHandler(rpcErrorHandler);
            app.addHook('preHandler', rpcValidator.buildHook('tenant'));
            app.post('/rpc', async (_req, reply) => reply.send({}));
            return app;
        }

        async function createTenantKeyWhitelisting(ipAddress: string) {
            const generated = apiKeyService.generate();
            await apiKeysRepo.create({
                tenantId: tenant.id,
                name: 'Test Key',
                keyHash: generated.keyHash,
                keyPrefix: generated.keyPrefix,
                expiresAt: new Date(Date.now() + 86400000)
            });
            await ipWhitelistRepo.create({ tenantId: tenant.id, ipAddress, description: 'Test IP' });
            return generated;
        }

        it('reports the length of a malformed key with the caller IP and key prefix', async () => {
            const response = await rpcApp().inject({
                method: 'POST',
                url: '/rpc',
                remoteAddress: '8.8.8.8',
                headers: { [API_KEY_HEADER]: `priv_sk_${'a'.repeat(65)}` }
            });

            expect(response.statusCode).toEqual(200);
            expect(response.json()).toEqual({
                jsonrpc: '2.0',
                id: null,
                error: {
                    code: UNAUTHORIZED_ERROR_CODE,
                    message:
                        'Malformed API key: expected priv_sk_ followed by 64 letters or digits (72 characters), got 73',
                    data: { clientIp: '8.8.8.8', keyPrefix: 'priv_sk_aaaa' }
                }
            });
        });

        it('returns the same message for an unknown key and a key used from a blocked IP', async () => {
            const generated = await createTenantKeyWhitelisting('10.0.0.1');
            const app = rpcApp();

            const unknown = await app.inject({
                method: 'POST',
                url: '/rpc',
                remoteAddress: '8.8.8.8',
                headers: { [API_KEY_HEADER]: `priv_sk_${'b'.repeat(64)}` }
            });
            const blocked = await app.inject({
                method: 'POST',
                url: '/rpc',
                remoteAddress: '8.8.8.8',
                headers: { [API_KEY_HEADER]: generated.fullKey }
            });

            expect(unknown.json().error).toEqual({
                code: UNAUTHORIZED_ERROR_CODE,
                message: 'API key rejected',
                data: { clientIp: '8.8.8.8', keyPrefix: 'priv_sk_bbbb' }
            });
            expect(blocked.json().error).toEqual({
                code: UNAUTHORIZED_ERROR_CODE,
                message: 'API key rejected',
                data: { clientIp: '8.8.8.8', keyPrefix: generated.keyPrefix }
            });
        });

        it.each([
            '10.0.0.5',
            '127.0.0.1',
            '100.64.0.1',
            'fd00::1'
        ])('omits the non-public client IP %s', async (remoteAddress) => {
            const response = await rpcApp().inject({
                method: 'POST',
                url: '/rpc',
                remoteAddress,
                headers: { [API_KEY_HEADER]: `priv_sk_${'b'.repeat(64)}` }
            });

            expect(response.json().error.data).toEqual({ keyPrefix: 'priv_sk_bbbb' });
        });

        it('omits the key prefix when no key is sent', async () => {
            const response = await rpcApp().inject({ method: 'POST', url: '/rpc' });

            expect(response.json().error).toEqual({
                code: UNAUTHORIZED_ERROR_CODE,
                message: 'Malformed API key: expected priv_sk_ followed by 64 letters or digits (72 characters), got 0',
                data: {}
            });
        });

        it('reports repeated headers, which arrive joined by commas, and audits them as invalid format', async () => {
            const response = await rpcApp().inject({
                method: 'POST',
                url: '/rpc',
                headers: { [API_KEY_HEADER]: 'priv_sk_aaaa, priv_sk_bbbb' }
            });

            expect(response.json().error).toEqual({
                code: UNAUTHORIZED_ERROR_CODE,
                message: 'Multiple X-API-Key headers',
                data: { keyPrefix: 'priv_sk_aaaa' }
            });
            const logs = await auditLogsRepo.findPaginated(
                { actionType: 'api-key.auth-failure.invalid-key' },
                { limit: 10, offset: 0 }
            );
            expect(logs.items.map((log) => log.actionDetails)).toMatchObject([{ reason: 'invalid_format' }]);
        });

        it('logs one warn line per failure without the full key', async ({ db }) => {
            const logger = pino({ level: 'silent' });
            const warn = vi.spyOn(logger, 'warn');
            const rpcValidator = new ApiKeyAuthValidator({
                logger,
                apiKeyService,
                repos: new Repositories(db),
                auditLogsService
            });
            const generated = await createTenantKeyWhitelisting('10.0.0.1');

            await rpcApp(rpcValidator).inject({
                method: 'POST',
                url: '/rpc',
                remoteAddress: '10.0.0.7',
                headers: { [API_KEY_HEADER]: generated.fullKey, 'x-forwarded-for': '8.8.8.8' }
            });

            expect(warn).toHaveBeenCalledTimes(1);
            expect(warn).toHaveBeenCalledWith(
                {
                    event: 'api_key.auth_failed',
                    reason: 'ip_not_whitelisted',
                    keyPrefix: generated.keyPrefix,
                    clientIp: '10.0.0.7',
                    'x-forwarded-for': '8.8.8.8',
                    requestId: undefined,
                    traceId: undefined
                },
                expect.any(String)
            );
            expect(JSON.stringify(warn.mock.calls)).not.toContain(generated.fullKey);
        });
    });
});
