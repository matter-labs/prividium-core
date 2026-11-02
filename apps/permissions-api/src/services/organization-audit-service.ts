import { AUDIT_ACTIONS } from '@repo/access-control';
import type { AuditLogWithAudience } from '#repositories/audit-logs-repository';

const API_KEY_AUTH_FAILURES: string[] = [
    AUDIT_ACTIONS.M2M_APP_API_KEY_AUTH_FAILURE_INVALID_KEY,
    AUDIT_ACTIONS.M2M_APP_API_KEY_AUTH_IP_BLOCKED
];

export function organizationAuditSummary(log: AuditLogWithAudience, organizationId: string) {
    const { affectedOrganizationIds: _audience, ...event } = log;

    const stringKeys = ['resourceType', 'resourceId', 'operation', 'result'];
    if (API_KEY_AUTH_FAILURES.includes(event.actionType)) stringKeys.push('reason', 'clientIp', 'm2mAppId');

    const actionDetails: Record<string, unknown> = {};
    for (const key of stringKeys) {
        const value = event.actionDetails[key];
        if (typeof value === 'string') actionDetails[key] = value;
    }
    if (typeof event.actionDetails.statusCode === 'number') {
        actionDetails.statusCode = event.actionDetails.statusCode;
    }
    const changes = event.actionDetails.organizationLinkChanges;
    if (
        event.actionType === AUDIT_ACTIONS.M2M_APP_ORGANIZATIONS_UPDATE &&
        typeof changes === 'object' &&
        changes !== null
    ) {
        const change = (changes as Record<string, unknown>)[organizationId];
        if (change === 'added' || change === 'removed') actionDetails.organizationLinkChange = change;
    }

    return {
        ...event,
        activeOrganizationId: event.activeOrganizationId === organizationId ? organizationId : null,
        activeUserId: event.activeOrganizationId === organizationId ? event.activeUserId : null,
        activeTenantId: null,
        activeServiceId: null,
        authSubject: null,
        ipAddress: null,
        userAgent: null,
        actionDetails
    };
}
