import { asc, eq, sql } from 'drizzle-orm';
import type { PinoLogger } from '#utils/logger';
import type { DB } from '.';
import { contractTemplatePermissionsTable } from './schema';

const SAMPLE_SIZE = 20;

export async function logTemplatePermissionScope(
    db: Pick<DB, 'execute' | 'select'>,
    logger: PinoLogger,
    phase: 'before_migrations' | 'after_migrations'
): Promise<void> {
    // An older installation may not have the table or column yet.
    const column = await db.execute(sql`
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'contract_template_permissions'
          AND column_name = 'organization_only'
    `);
    if (column.rowCount === 0) {
        logger.info(
            { event: 'template_permission_scope', phase, status: 'schema_pending' },
            'Template permission organization scope is not available before schema migration'
        );
        return;
    }

    const candidates = await db
        .select({
            id: contractTemplatePermissionsTable.id,
            templateId: contractTemplatePermissionsTable.templateId,
            total: sql<number>`count(*) over ()`.mapWith(Number)
        })
        .from(contractTemplatePermissionsTable)
        .where(eq(contractTemplatePermissionsTable.organizationOnly, false))
        .orderBy(asc(contractTemplatePermissionsTable.id))
        .limit(SAMPLE_SIZE);
    const unscopedCount = candidates[0]?.total ?? 0;
    const details = {
        event: 'template_permission_scope',
        phase,
        status: unscopedCount === 0 ? 'clear' : 'review_required',
        unscopedCount,
        sample: candidates.map(({ id, templateId }) => ({ id, templateId })),
        sampleTruncated: unscopedCount > candidates.length
    };

    if (unscopedCount > 0) {
        logger.warn(details, 'Unscoped template permissions found; review intentional cross-organization grants');
    } else {
        logger.info(details, 'No unscoped template permissions found');
    }
}
