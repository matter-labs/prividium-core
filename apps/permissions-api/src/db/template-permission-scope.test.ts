import { CLUSTER_URL } from '@repo/test-deps';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MIGRATIONS_FOLDER } from '#test/global-setup';
import { type DatabaseBeforeMigration, databaseBeforeMigration } from '#test/migration-upgrade';
import { customLogger } from '#utils/logger';
import { createDb } from '.';
import { runMigrations } from './migrate';
import * as schema from './schema';
import { logTemplatePermissionScope } from './template-permission-scope';

const MIGRATION = '0092_repair_template_permission_organization_scope';
const JOB_ID = 'migration:repair_template_permission_organization_scope';

describe('template permission organization scope repair and deployment logs', () => {
    let legacy: DatabaseBeforeMigration;
    let templateId: number;
    const logs: Record<string, unknown>[] = [];
    const logger = customLogger({}, { write: (line) => logs.push(JSON.parse(line)) });

    beforeEach(async () => {
        logs.length = 0;
        legacy = await databaseBeforeMigration(MIGRATION);
        const result = await legacy.pool.query<{ id: number }>(`
            INSERT INTO contract_templates (template_key, name, abi)
            VALUES ('scope-repair', 'Scope repair', '[]') RETURNING id
        `);
        templateId = result.rows[0]!.id;
    }, 120_000);

    afterEach(async () => {
        await legacy?.drop();
    });

    async function seedPermissions(count: number, organizationOnly = false) {
        return (
            await legacy.pool.query<{ id: number }>(
                `
            INSERT INTO contract_template_permissions
                (template_id, method_selector, function_signature, access_type, rule_type, organization_only, updated_at)
            SELECT $1, decode(lpad(to_hex(n), 8, '0'), 'hex'), 'function method' || n || '()',
                'read', 'public', $3, '2026-01-01'::timestamptz
            FROM generate_series(1, $2::integer) n
            RETURNING id
        `,
                [templateId, count, organizationOnly]
            )
        ).rows.map(({ id }) => id);
    }

    const database = () => drizzle(legacy.pool, { schema, casing: 'snake_case' });

    async function upgrade() {
        const result = await legacy.pool.query<{ name: string }>('SELECT current_database() AS name');
        const db = createDb(`${CLUSTER_URL}/${result.rows[0]!.name}`, logger);
        try {
            await runMigrations(db, logger, MIGRATIONS_FOLDER);
        } finally {
            await db.close();
        }
    }

    it('repairs legacy rows, preserves other fields and relations, audits the repair, and logs before/after counts', async () => {
        const ids = await seedPermissions(3);
        await legacy.pool.query('UPDATE contract_template_permissions SET organization_only = true WHERE id = $1', [
            ids[2]
        ]);
        await legacy.pool.query(
            `INSERT INTO roles (id, role_name, system_permissions, is_system_role) VALUES ('scope-role', 'Scope', '{}', false)`
        );
        await legacy.pool.query(
            `
            UPDATE contract_template_permissions SET rule_type = 'checkRoleAndRestrictArgument', is_umbrella = true
            WHERE id = $1
        `,
            [ids[0]]
        );
        await legacy.pool.query(
            'INSERT INTO contract_template_permission_roles (permission_id, role_id) VALUES ($1, $2)',
            [ids[0], 'scope-role']
        );
        await legacy.pool.query(
            'INSERT INTO contract_template_argument_restrictions (permission_id, argument_index) VALUES ($1, 0)',
            [ids[0]]
        );
        const before = (await legacy.pool.query('SELECT * FROM contract_template_permissions ORDER BY id')).rows;

        await upgrade();

        const after = (await legacy.pool.query('SELECT * FROM contract_template_permissions ORDER BY id')).rows;
        expect(after[2]).toEqual(before[2]);
        for (const index of [0, 1]) {
            expect(after[index]).toEqual({ ...before[index], organization_only: true, updated_at: expect.any(Date) });
            expect(after[index].updated_at.getTime()).toBeGreaterThan(before[index].updated_at.getTime());
        }
        expect(
            (
                await legacy.pool.query(
                    'SELECT role_id FROM contract_template_permission_roles WHERE permission_id = $1',
                    [ids[0]]
                )
            ).rows
        ).toEqual([{ role_id: 'scope-role' }]);
        expect(
            (
                await legacy.pool.query(
                    'SELECT argument_index FROM contract_template_argument_restrictions WHERE permission_id = $1',
                    [ids[0]]
                )
            ).rows
        ).toEqual([{ argument_index: 0 }]);

        const audits = (
            await legacy.pool.query(
                `
            SELECT primary_key, old_row, new_row FROM db_mutation_audit_logs
            WHERE job_id = $1 AND table_name = 'contract_template_permissions' ORDER BY primary_key
        `,
                [JOB_ID]
            )
        ).rows;
        expect(audits).toHaveLength(2);
        expect(audits.map((audit) => Number(audit.primary_key)).sort()).toEqual(ids.slice(0, 2).sort());
        for (const audit of audits) {
            expect(audit.old_row.organization_only).toBe(false);
            expect(audit.new_row.organization_only).toBe(true);
        }
        expect(logs.filter((log) => log.event === 'template_permission_scope')).toEqual([
            expect.objectContaining({
                event: 'template_permission_scope',
                phase: 'before_migrations',
                level: 'warn',
                unscopedCount: 2,
                sample: ids.slice(0, 2).map((id) => ({ id, templateId })),
                sampleTruncated: false
            }),
            expect.objectContaining({
                event: 'template_permission_scope',
                phase: 'after_migrations',
                level: 'info',
                status: 'clear',
                unscopedCount: 0,
                sample: []
            })
        ]);

        await legacy.applyTarget();
        expect(
            (
                await legacy.pool.query('SELECT count(*)::int AS count FROM db_mutation_audit_logs WHERE job_id = $1', [
                    JOB_ID
                ])
            ).rows
        ).toEqual([{ count: 2 }]);

        await legacy.pool.query('UPDATE contract_template_permissions SET organization_only = false WHERE id = $1', [
            ids[0]
        ]);
        await migrate(database(), { migrationsFolder: MIGRATIONS_FOLDER });
        expect(
            (
                await legacy.pool.query('SELECT organization_only FROM contract_template_permissions WHERE id = $1', [
                    ids[0]
                ])
            ).rows
        ).toEqual([{ organization_only: false }]);
        await logTemplatePermissionScope(database(), logger, 'after_migrations');
        expect(logs.at(-1)).toMatchObject({ status: 'review_required', unscopedCount: 1 });
    });

    it('caps log samples while reporting the full candidate count', async () => {
        const ids = await seedPermissions(23);
        await logTemplatePermissionScope(database(), logger, 'before_migrations');
        expect(logs[0]).toMatchObject({
            unscopedCount: 23,
            sampleTruncated: true,
            sample: ids.slice(0, 20).map((id) => ({ id, templateId }))
        });
        expect(
            (
                await legacy.pool.query(
                    'SELECT count(*)::int AS count FROM contract_template_permissions WHERE organization_only = false'
                )
            ).rows
        ).toEqual([{ count: 23 }]);
    });

    it('reports a clean database and a schema that has not yet gained organization scope', async () => {
        await logTemplatePermissionScope(database(), logger, 'before_migrations');
        expect(logs.at(-1)).toMatchObject({ status: 'clear', unscopedCount: 0 });
        await legacy.pool.query('ALTER TABLE contract_template_permissions DROP COLUMN organization_only');
        await logTemplatePermissionScope(database(), logger, 'before_migrations');
        expect(logs.at(-1)).toMatchObject({ status: 'schema_pending', phase: 'before_migrations' });
    });
});
