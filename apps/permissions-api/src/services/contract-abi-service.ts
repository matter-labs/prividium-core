import type { ChainAction, ChainAddress } from '@repo/api-kit';
import type { Repositories } from '#db/index';
import type { MethodAccessType } from '#db/schema';
import type { User } from '#repositories/users-repository';
import { EntityNotFound } from '#utils/error-types';
import { parseStoredInterface } from '#utils/stored-interface';

type Permission = {
    ruleType: string;
    permissionId: number;
    isContractPermission: boolean;
    functionSignature: string;
    accessType: MethodAccessType;
};

type FunctionData = {
    selector: ChainAction;
    signature: string;
    name: string;
    accessType: MethodAccessType;
};

export type FilteredAbiResult = {
    contractAddress: ChainAddress;
    name: string | null;
    abi: unknown[];
    functions: FunctionData[];
};

type Deps = {
    repos: Repositories;
    multiOrgEnabled?: boolean;
};

export class ContractAbiService {
    private readonly repos: Repositories;
    private readonly multiOrgEnabled: boolean;

    constructor({ repos, multiOrgEnabled = false }: Deps) {
        this.repos = repos;
        this.multiOrgEnabled = multiOrgEnabled;
    }

    async getFilteredAbi(user: User, contractAddress: ChainAddress): Promise<FilteredAbiResult> {
        const userRoleIds = user.roles.map((r) => r.id);

        const contract = await this.repos.contracts.findByAddress(contractAddress);

        // Mirrors AuthorizationService step 7 at contract granularity: while MULTI_ORG_ENABLED
        // is on, an org-owned contract reads as not-found to callers outside that org (zone
        // users included), so cross-org existence never leaks. Zone-level contracts
        // (organizationId null) stay visible to everyone. Coarser than the RPC check on
        // purpose: a permission a zone operator opened zone-wide (organizationOnly=false)
        // stays callable cross-org via RPC but is not disclosed here.
        if (this.multiOrgEnabled && contract.organizationId && contract.organizationId !== user.organizationId) {
            throw new EntityNotFound('Contract', { contractAddress });
        }
        const contractInterface = parseStoredInterface(contract.abi);
        const templateInterface =
            contract.templateId !== null
                ? parseStoredInterface((await this.repos.templates.getById(contract.templateId)).abi)
                : undefined;

        const permissionMap = await this.buildPermissionMap(contractAddress, contract.templateId);

        const roleAccessMap = await this.batchFetchRoleAccess(permissionMap, userRoleIds);

        const accessibleFunctionMap = this.determineAccessibleFunctions(permissionMap, roleAccessMap, userRoleIds);

        return {
            contractAddress: contract.contractAddress,
            name: contract.name,
            abi: contractInterface.visibleEntries((action) => accessibleFunctionMap.has(action), templateInterface),
            functions: [...accessibleFunctionMap.values()]
        };
    }

    private async buildPermissionMap(
        contractAddress: ChainAddress,
        templateId: number | null
    ): Promise<Map<string, Permission>> {
        const contractPermissions =
            await this.repos.contractFunctionPermissions.findAllByContractAddress(contractAddress);

        const templatePermissions = templateId
            ? await this.repos.templatePermissions.findAllByTemplateId(templateId)
            : [];

        const permissionMap = new Map<string, Permission>();

        for (const perm of templatePermissions) {
            permissionMap.set(perm.methodSelector, {
                ruleType: perm.ruleType,
                permissionId: perm.id,
                isContractPermission: false,
                functionSignature: perm.functionSignature,
                accessType: perm.accessType as MethodAccessType
            });
        }

        for (const perm of contractPermissions) {
            permissionMap.set(perm.methodSelector, {
                ruleType: perm.ruleType,
                permissionId: perm.id,
                isContractPermission: true,
                functionSignature: perm.functionSignature,
                accessType: perm.accessType as MethodAccessType
            });
        }

        return permissionMap;
    }

    private async batchFetchRoleAccess(
        permissionMap: Map<string, Permission>,
        userRoleIds: string[]
    ): Promise<Map<number, boolean>> {
        if (userRoleIds.length === 0) {
            return new Map();
        }

        const contractPermIds: number[] = [];
        const templatePermIds: number[] = [];

        for (const perm of permissionMap.values()) {
            if (
                perm.ruleType === 'checkRole' ||
                perm.ruleType === 'checkRoleOrRestrictArgument' ||
                perm.ruleType === 'checkRoleAndRestrictArgument'
            ) {
                if (perm.isContractPermission) {
                    contractPermIds.push(perm.permissionId);
                } else {
                    templatePermIds.push(perm.permissionId);
                }
            }
        }

        const [contractAccessSet, templateAccessSet] = await Promise.all([
            this.repos.contractFunctionPermissions.findPermissionIdsWithUserRoles(contractPermIds, userRoleIds),
            this.repos.templatePermissions.findPermissionIdsWithUserRoles(templatePermIds, userRoleIds)
        ]);

        const hasAccess = new Map<number, boolean>();
        for (const permissionId of contractAccessSet) {
            hasAccess.set(permissionId, true);
        }
        for (const permissionId of templateAccessSet) {
            hasAccess.set(permissionId, true);
        }
        return hasAccess;
    }

    private determineAccessibleFunctions(
        permissionMap: Map<string, Permission>,
        roleAccessMap: Map<number, boolean>,
        userRoleIds: string[]
    ): Map<string, FunctionData> {
        const result = new Map<string, FunctionData>();

        for (const [selector, permission] of permissionMap) {
            let isAccessible = false;

            if (permission.ruleType === 'public') {
                isAccessible = true;
            } else if (
                permission.ruleType === 'checkRole' ||
                permission.ruleType === 'checkRoleOrRestrictArgument' ||
                permission.ruleType === 'checkRoleAndRestrictArgument'
            ) {
                if (userRoleIds.length > 0) {
                    isAccessible = roleAccessMap.get(permission.permissionId) ?? false;
                }
            } else if (permission.ruleType === 'restrictArgument') {
                isAccessible = true;
            }

            if (isAccessible) {
                const funcName = permission.functionSignature.replace(/^function\s+/, '').split('(')[0] || '';
                result.set(selector, {
                    selector,
                    signature: permission.functionSignature,
                    name: funcName,
                    accessType: permission.accessType
                });
            }
        }

        return result;
    }
}
