import { and, eq, sql } from 'drizzle-orm';
import pino from 'pino';
import { toFunctionSelector } from 'viem';
import { beforeEach, describe, expect } from 'vitest';
import { ZKSYNC_SYSTEM_CONTRACTS } from '#chains/evm/system-contracts';
import type { DB } from '#db/index';
import { Repositories } from '#db/index';
import {
    contractFunctionPermissionRolesTable,
    contractFunctionPermissionsTable,
    contractsTable,
    dbMutationAuditLogsTable,
    rolesTable
} from '#db/schema';
import { type Fixture, it } from '#test/unit-test-context';
import { syncSystemContracts } from './sync';

const logger = pino({ level: 'silent' });

describe('syncSystemContracts', () => {
    const registryEntry = ZKSYNC_SYSTEM_CONTRACTS[0]!;
    const registryAddress = registryEntry.address;

    beforeEach<Fixture>(async ({ db }) => {
        new Repositories(db);
    });

    it('inserts missing system contracts', async ({ db }) => {
        await syncSystemContracts(db, logger, ZKSYNC_SYSTEM_CONTRACTS);

        const row = await db.query.contractsTable.findFirst({
            where: eq(contractsTable.contractAddress, registryAddress)
        });
        expect(row).toBeDefined();
        expect(row!.isSystemContract).toBe(true);
        expect(row!.name).toBe(registryEntry.name);
        expect(row!.abi).toBe(registryEntry.abi);
        expect(row!.templateId).toBeNull();

        const logs = await findSyncMutations(db, registryAddress);
        expect(logs).toHaveLength(1);
        expect(logs[0]).toMatchObject({
            operation: 'INSERT',
            tableName: 'contracts',
            oldRow: null,
            newRow: expect.objectContaining({ name: registryEntry.name })
        });
    });

    it('registers shared contracts without granting method access or data disclosure', async ({ db }) => {
        await syncSystemContracts(db, logger, ZKSYNC_SYSTEM_CONTRACTS);
        const contracts = await db.query.contractsTable.findMany();
        expect(contracts).toHaveLength(ZKSYNC_SYSTEM_CONTRACTS.length);
        for (const contract of contracts) {
            expect(contract).toMatchObject({
                isSystemContract: true,
                organizationId: null,
                templateId: null,
                discloseBytecode: false,
                discloseErc20TotalSupply: false
            });
        }
        expect(await db.query.contractFunctionPermissionsTable.findMany()).toEqual([]);
        expect(await db.query.contractEventPermissionsTable.findMany()).toEqual([]);
    });

    it('overwrites conflicting existing contract at same address', async ({ db }) => {
        // Pre-insert a regular contract at the same address with different metadata
        await db.insert(contractsTable).values({
            contractAddress: registryAddress,
            abi: '[]',
            name: 'OldName',
            description: 'Old description',
            discloseErc20TotalSupply: true,
            discloseBytecode: true,
            isSystemContract: false,
            disclosureStartBlock: '0x0'
        });

        await syncSystemContracts(db, logger, ZKSYNC_SYSTEM_CONTRACTS);

        const row = await db.query.contractsTable.findFirst({
            where: eq(contractsTable.contractAddress, registryAddress)
        });
        expect(row!.isSystemContract).toBe(true);
        expect(row!.name).toBe(registryEntry.name);
        expect(row!.abi).toBe(registryEntry.abi);
        expect(row!.discloseErc20TotalSupply).toBe(registryEntry.discloseErc20TotalSupply);
        expect(row!.discloseBytecode).toBe(registryEntry.discloseBytecode);

        const logs = await findSyncMutations(db, registryAddress, 'UPDATE');
        expect(logs).toHaveLength(1);
        expect(logs[0]).toMatchObject({
            operation: 'UPDATE',
            tableName: 'contracts'
        });

        const oldRow = logs[0]!.oldRow as Record<string, unknown>;
        const newRow = logs[0]!.newRow as Record<string, unknown>;
        expect(oldRow).toMatchObject({
            abi: '[]',
            name: 'OldName',
            description: 'Old description',
            disclose_erc20_total_supply: true,
            disclose_bytecode: true,
            is_system_contract: false
        });
        expect(newRow).toMatchObject({
            abi: registryEntry.abi,
            name: registryEntry.name,
            description: registryEntry.description,
            disclose_erc20_total_supply: registryEntry.discloseErc20TotalSupply,
            disclose_bytecode: registryEntry.discloseBytecode,
            is_system_contract: true
        });
    });

    it("opens a contract's public functions when it first registers it, and leaves them to admins after", async ({
        db
    }) => {
        const opened = [{ ...registryEntry, publicFunctions: ['function withdraw(address)'] }];
        const rules = () =>
            db.query.contractFunctionPermissionsTable.findMany({
                where: eq(contractFunctionPermissionsTable.contractAddress, registryAddress)
            });

        await syncSystemContracts(db, logger, opened);
        expect(await rules()).toEqual([
            expect.objectContaining({
                methodSelector: toFunctionSelector('withdraw(address)'),
                accessType: 'write',
                ruleType: 'public'
            })
        ]);

        await db
            .delete(contractFunctionPermissionsTable)
            .where(eq(contractFunctionPermissionsTable.contractAddress, registryAddress));
        await syncSystemContracts(db, logger, opened);
        expect(await rules()).toEqual([]);
    });

    it('takes over a contract an admin registered at the address, keeping its rules and opening none', async ({
        db
    }) => {
        await db.insert(contractsTable).values({
            contractAddress: registryAddress,
            abi: '[]',
            name: 'Registered by an admin',
            description: null,
            discloseErc20TotalSupply: false,
            discloseBytecode: false,
            isSystemContract: false,
            disclosureStartBlock: '0x0'
        });
        await db.insert(contractFunctionPermissionsTable).values({
            contractAddress: registryAddress,
            methodSelector: '0x12345678',
            accessType: 'write',
            functionSignature: 'function test()',
            ruleType: 'public'
        });

        await syncSystemContracts(db, logger, [{ ...registryEntry, publicFunctions: ['function withdraw(address)'] }]);

        expect(
            await db.query.contractsTable.findFirst({ where: eq(contractsTable.contractAddress, registryAddress) })
        ).toMatchObject({ isSystemContract: true, name: registryEntry.name, templateId: null });
        const rules = await db.query.contractFunctionPermissionsTable.findMany({
            where: eq(contractFunctionPermissionsTable.contractAddress, registryAddress)
        });
        expect(rules.map((rule) => rule.methodSelector)).toEqual(['0x12345678']);
    });

    it('preserves existing function permissions', async ({ db }) => {
        // Pre-insert the contract
        await db.insert(contractsTable).values({
            contractAddress: registryAddress,
            abi: registryEntry.abi,
            name: registryEntry.name,
            description: registryEntry.description,
            discloseErc20TotalSupply: registryEntry.discloseErc20TotalSupply,
            discloseBytecode: registryEntry.discloseBytecode,
            isSystemContract: true,
            disclosureStartBlock: '0x0'
        });

        // Add a function permission
        await db.insert(contractFunctionPermissionsTable).values({
            contractAddress: registryAddress,
            methodSelector: '0x12345678',
            accessType: 'read',
            functionSignature: 'function test() view returns (uint256)',
            ruleType: 'public'
        });

        await syncSystemContracts(db, logger, ZKSYNC_SYSTEM_CONTRACTS);

        // Permission should still exist
        const permissions = await db.query.contractFunctionPermissionsTable.findMany({
            where: eq(contractFunctionPermissionsTable.contractAddress, registryAddress)
        });
        expect(permissions).toHaveLength(1);
        expect(permissions[0]!.methodSelector).toBe('0x12345678');

        // No UPDATE or DELETE should occur — sync is a no-op for unchanged contracts
        const updateLogs = await findSyncMutations(db, registryAddress, 'UPDATE');
        const deleteLogs = await findSyncMutations(db, registryAddress, 'DELETE');
        expect(updateLogs).toHaveLength(0);
        expect(deleteLogs).toHaveLength(0);
    });

    it('forces templateId=null', async ({ db }) => {
        // Even if someone set a templateId, sync should reset it to null
        // (We can't set a foreign key here without a real template, but we can verify
        // the sync output always has templateId=null)
        await syncSystemContracts(db, logger, ZKSYNC_SYSTEM_CONTRACTS);

        const row = await db.query.contractsTable.findFirst({
            where: eq(contractsTable.contractAddress, registryAddress)
        });
        expect(row!.templateId).toBeNull();
    });

    it('removes stale system contracts after registry removal', async ({ db }) => {
        const staleAddress = '0x0000000000000000000000000000000000099999';

        // Insert a stale system contract (marked as system but not in registry)
        await db.insert(contractsTable).values({
            contractAddress: staleAddress,
            abi: '[]',
            name: 'StaleContract',
            description: null,
            isSystemContract: true,
            disclosureStartBlock: '0x0'
        });

        await syncSystemContracts(db, logger, ZKSYNC_SYSTEM_CONTRACTS);

        // Stale system contract should be deleted
        const staleRow = await db.query.contractsTable.findFirst({
            where: eq(contractsTable.contractAddress, staleAddress)
        });
        expect(staleRow).toBeUndefined();

        const logs = await findSyncMutations(db, staleAddress, 'DELETE');
        expect(logs).toHaveLength(1);
        expect(logs[0]).toMatchObject({
            operation: 'DELETE',
            tableName: 'contracts',
            newRow: null,
            oldRow: expect.objectContaining({
                abi: '[]',
                name: 'StaleContract',
                description: null,
                is_system_contract: true
            })
        });

        // Registry contract should still exist
        const registryRow = await db.query.contractsTable.findFirst({
            where: eq(contractsTable.contractAddress, registryAddress)
        });
        expect(registryRow).toBeDefined();
    });

    it('does not remove non-system contracts', async ({ db }) => {
        const regularAddress = '0x0000000000000000000000000000000000088888';

        // Insert a regular contract (not marked as system)
        await db.insert(contractsTable).values({
            contractAddress: regularAddress,
            abi: '[]',
            name: 'RegularContract',
            description: null,
            isSystemContract: false,
            disclosureStartBlock: '0x0'
        });

        await syncSystemContracts(db, logger, ZKSYNC_SYSTEM_CONTRACTS);

        // Regular contract should still exist
        const regularRow = await db.query.contractsTable.findFirst({
            where: eq(contractsTable.contractAddress, regularAddress)
        });
        expect(regularRow).toBeDefined();
        expect(regularRow!.isSystemContract).toBe(false);
    });

    it('leaves the system contracts and their permissions alone when the chain declares none', async ({ db }) => {
        const regularAddress = '0x0000000000000000000000000000000000088888';
        await db.insert(contractsTable).values([
            {
                contractAddress: registryAddress,
                abi: registryEntry.abi,
                name: registryEntry.name,
                description: registryEntry.description,
                isSystemContract: true,
                disclosureStartBlock: '0x0'
            },
            {
                contractAddress: regularAddress,
                abi: '[]',
                name: 'RegularContract',
                description: null,
                isSystemContract: false,
                disclosureStartBlock: '0x0'
            }
        ]);
        const [role] = await db
            .insert(rolesTable)
            .values({ roleName: 'reader', systemPermissions: [], isSystemRole: false })
            .returning();
        const [permission] = await db
            .insert(contractFunctionPermissionsTable)
            .values({
                contractAddress: registryAddress,
                methodSelector: '0x12345678',
                accessType: 'read',
                functionSignature: 'function test() view returns (uint256)',
                ruleType: 'checkRole'
            })
            .returning();
        await db
            .insert(contractFunctionPermissionRolesTable)
            .values({ permissionId: permission!.id, roleId: role!.id });

        await syncSystemContracts(db, logger, []);

        expect(await db.query.contractsTable.findMany()).toEqual([
            expect.objectContaining({ contractAddress: registryAddress, isSystemContract: true }),
            expect.objectContaining({ contractAddress: regularAddress, isSystemContract: false })
        ]);
        expect(await db.query.contractFunctionPermissionsTable.findMany()).toHaveLength(1);
        expect(await db.query.contractFunctionPermissionRolesTable.findMany()).toHaveLength(1);
    });

    it('matches its rows however the module spells an address', async ({ db }) => {
        const lowercased = ZKSYNC_SYSTEM_CONTRACTS.map((contract) => ({
            ...contract,
            address: contract.address.toLowerCase()
        }));

        await syncSystemContracts(db, logger, lowercased);
        await syncSystemContracts(db, logger, lowercased);

        const rows = await db.query.contractsTable.findMany({ where: eq(contractsTable.isSystemContract, true) });
        expect(rows.map((row) => row.contractAddress).sort()).toEqual(
            ZKSYNC_SYSTEM_CONTRACTS.map((contract) => contract.address).sort()
        );
        expect(await findSyncMutations(db, registryAddress)).toHaveLength(1);
    });

    it('is idempotent', async ({ db }) => {
        await syncSystemContracts(db, logger, ZKSYNC_SYSTEM_CONTRACTS);
        await syncSystemContracts(db, logger, ZKSYNC_SYSTEM_CONTRACTS);

        const rows = await db.query.contractsTable.findMany({
            where: eq(contractsTable.isSystemContract, true)
        });
        expect(rows).toHaveLength(ZKSYNC_SYSTEM_CONTRACTS.length);

        const logs = await findSyncMutations(db, registryAddress);
        expect(logs).toHaveLength(1);
        expect(logs[0]!.operation).toBe('INSERT');
    });

    async function findSyncMutations(db: DB, contractAddress: string, operation?: 'INSERT' | 'UPDATE' | 'DELETE') {
        // contract_address is stored as bytea; jsonb encodes it as '\x<hex-without-0x>'
        const byteaHex = `\\x${contractAddress.slice(2).toLowerCase()}`;
        const conditions = [
            eq(dbMutationAuditLogsTable.tableName, 'contracts'),
            sql`COALESCE(new_row->>'contract_address', old_row->>'contract_address') = ${byteaHex}`
        ];
        if (operation) {
            conditions.push(eq(dbMutationAuditLogsTable.operation, operation));
        }
        return db
            .select()
            .from(dbMutationAuditLogsTable)
            .where(and(...conditions))
            .orderBy(dbMutationAuditLogsTable.occurredAt);
    }
});
