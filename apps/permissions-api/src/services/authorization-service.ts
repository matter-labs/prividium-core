import {
    type ChainAction,
    type ChainAddress,
    type InterfaceFunction,
    type OverlayRuleId,
    selectedChain
} from '@repo/api-kit';
import { and, eq, inArray } from 'drizzle-orm';
import { type Address, type Hex, size, toFunctionSelector } from 'viem';
import { z } from 'zod/v4';
import {
    decideWatchdogCall,
    decideWatchdogFrame,
    decideWatchdogTransfer,
    WATCHDOG_NOT_GRANTED
} from '#chains/evm/watchdog-grant';
import type { Repositories } from '#db/index';
import {
    argumentRestrictionsTable,
    contractFunctionPermissionRolesTable,
    contractFunctionPermissionsTable,
    contractsTable,
    contractTemplateArgumentRestrictionsTable,
    contractTemplatePermissionRolesTable,
    contractTemplatePermissionsTable,
    contractTemplatesTable,
    type MethodAccessType
} from '#db/schema';
import type { User, UserWithRoles } from '#repositories/users-repository';
import { EntityNotFound } from '#utils/error-types';
import { extractSelector } from '#utils/extract-selector';
import { fetchChunked } from '#utils/fetch-chunked';
import { areHexEqual } from '#utils/hex';
import { belongsToDeletedOrganization } from '#utils/organization-membership';
import { fetchArgMap, fetchRoleSet } from '#utils/permission-reads';
import { isReservedContractAddress } from '#utils/reserved-contract-address';
import { findRuleFunction } from '#utils/rule-function';
import { userHasWallet } from '#utils/user-wallets';
import { isWatchdog } from '#utils/watchdog';
import { canInheritSystemContractUmbrella } from './system-contracts/umbrella-policy';

const EIP712_DOMAIN_SELECTOR = toFunctionSelector('eip712Domain()');

export const methodAuthorizationSchema = z.object({
    authorized: z.boolean()
});

/**
 * Boundary callers (admit, RPC authorizer, tenant, wallet) pass the RPC verb
 * intent (`'read'` or `'write'`). The row's `accessType` column is then
 * matched with `write ⊇ read`. Judge's inner-frame check passes
 * `'unenforced'`: the row's classification governs on its own mid-trace.
 * Role and argument gates always fire.
 */
export type AccessTypeCheck = MethodAccessType | 'unenforced';

/**
 * Stable identifier for the decision site that produced an authorization
 * result. The sequencer maps this back when surfacing policy rejections,
 * so adding or renaming a member is a wire change.
 */
export type RuleId =
    | 'tenant.not_associated'
    | 'user.not_found'
    | 'wallet.not_owned_by_user'
    | 'permission.missing'
    | 'permission.access_type_mismatch'
    | 'permission.org_mismatch'
    | 'user.organization_deleted'
    | 'user.suspended'
    | 'm2m.rpc_access_missing'
    | 'm2m.user_not_found'
    | 'rule.public.allow'
    | 'rule.check_role.allow'
    | 'rule.check_role.deny'
    | 'rule.restrict_argument.allow'
    | 'rule.restrict_argument.deny'
    | 'rule.restrict_argument.decode_failed'
    | 'rule.or.allow_role'
    | 'rule.or.allow_args'
    | 'rule.or.deny_both'
    | 'rule.and.allow'
    | 'rule.and.deny_role'
    | 'rule.and.deny_args'
    | 'rule.unknown'
    | 'transfer.native.allow'
    | 'deploy.allow'
    | 'deploy.address_not_owned'
    | 'deploy.permission_missing'
    | 'protocol.version_mismatch'
    | 'judge.no_frames'
    | 'judge.allow'
    | 'watchdog.grant'
    | 'watchdog.not_granted'
    | 'watchdog.foreign_recipient'
    // Contributed by a private feature's authorization overlay. The core does not
    // enumerate these: it forwards the id the overlay reported so the sequencer can
    // map a rejection back to the decision site that made it.
    | OverlayRuleId
    // Reported by an authorizer a composed feature supplies in place of the core's
    // (`AuthorizerFactory`); a namespace for the same reason as `OverlayRuleId`.
    | `authorizer.${string}`;

/**
 * Service-internal authorization result. Wider than `methodAuthorizationSchema`:
 * carries a stable `ruleId` identifying which decision site decided, plus an
 * optional human-readable `reason`. Consumed by the `/admit` policy route so
 * the sequencer can report rejections by the same rule id the Prividium API
 * would have used. External routes that expose only `authorized` (e.g.
 * `/wallet-actions/verify-allowance`) narrow this back down at the response
 * boundary.
 */
export type AuthorizationResult = {
    authorized: boolean;
    ruleId?: RuleId;
    reason?: string;
    /**
     * Set on allow when the matched method permission has `is_umbrella` enabled.
     * Judge reads this to skip recursion into the frame's subtree. Only
     * meaningful when `authorized === true`. Ignored on deny.
     */
    isUmbrella?: boolean;
    /** Set on the watchdog's grant: an authorization overlay must not narrow it. */
    exemptFromOverlays?: boolean;
};

type Deps = {
    repos: Repositories;
    multiOrgEnabled?: boolean;
    allowUmbrellaSystemReads?: boolean;
};

/**
 * Minimal shape of a function-permission row that the rule-type dispatch in
 * {@link AuthorizationService.decidePermission} reads. Both contract and
 * template permission rows satisfy it.
 */
type DecidablePermission = {
    id: number;
    accessType: MethodAccessType;
    ruleType: string;
    isUmbrella: boolean;
    organizationOnly: boolean;
};

/**
 * The contract row a decision reads. `undefined` means the address is not registered at all,
 * which is a different thing from a registered zone-level contract (`organizationId: null`).
 */
type RegisteredContract = { contractAddress: ChainAddress; organizationId: string | null };

/**
 * Outcome of evaluating one call in {@link AuthorizationService.checkUserAuthorizationForCalls}.
 * A call whose evaluation throws (for example an unparsable selector) is
 * captured as `error` instead of rejecting the whole batch, so the caller can
 * re-throw it at the matching point and stay fail-closed.
 */
export type FrameEvaluation = { kind: 'result'; result: AuthorizationResult } | { kind: 'error'; error: unknown };

/**
 * Where the decision request came from, for an authorizer that audits it.
 * `requestId` is the per-HTTP-request id, so a JSON-RPC batch shares one value.
 * Absent on the policy (`/admit`, `/judge`) and wallet-action paths.
 */
export type AuthorizationRequestContext = {
    rpcMethod?: string;
    requestId?: string;
};

/** One method authorization to decide: the acting wallet, the user behind it, and the call. */
export type MethodAuthorizationRequest = AuthorizationRequestContext & {
    fromAddress: Address | undefined;
    user: User;
    contractAddress: Address;
    calldata: Hex;
    accessTypeCheck: AccessTypeCheck;
};

export type ActionAuthorizationRequest = AuthorizationRequestContext & {
    actor: ChainAddress;
    user: User;
    target: ChainAddress;
    action: ChainAction;
    payload: unknown;
    accessTypeCheck: AccessTypeCheck;
};

/**
 * The decision surface the RPC path calls. Typed as an interface so a host can
 * serve `rpcRoutes` against its own engine instead of {@link AuthorizationService}.
 */
export interface MethodAuthorizer {
    checkMethodAuthorizationForUser(request: MethodAuthorizationRequest): Promise<AuthorizationResult>;

    checkActionForUser(request: ActionAuthorizationRequest): Promise<AuthorizationResult>;

    checkActionForTenant(
        tenantId: string,
        request: Omit<ActionAuthorizationRequest, 'user'>
    ): Promise<AuthorizationResult>;

    checkForTenant(
        tenantId: string,
        fromAddress: Hex,
        contractAddress: Hex,
        calldata: Hex,
        accessType: MethodAccessType,
        context?: AuthorizationRequestContext
    ): Promise<AuthorizationResult>;
}

/** A call put to a {@link SequencerAuthorizer}; `contractAddress` is whose permission row governs it. */
export type SequencerCall = { contractAddress: Address; calldata: Hex };

/** One frame of a judged trace, with the umbrella coverage the walk derived for it. */
export type SequencerFrame = SequencerCall & { umbrellaCovered: boolean };

/** What the boundary established about the transaction: the acting wallet and the access intent. */
export type SequencerFacts = { from: Address; accessType: AccessTypeCheck };

/**
 * The decision surface `/admit` and `/judge` call, generic in the subject a signer resolves to.
 * The protocol check, classification, decision cache and overlays stay in the services. Decisions are
 * cached by request, so each depends only on the request and the rules.
 */
export interface SequencerAuthorizer<S> {
    /** `undefined` when the address resolves to no subject. */
    resolveSigner(address: Address): Promise<S | undefined>;

    /** Admit only: refuses the subject itself, before the call is classified. */
    checkSigner(subject: S): Promise<AuthorizationResult | undefined>;

    checkTransfer(subject: S, to: Address): Promise<AuthorizationResult>;

    checkCall(subject: S, call: SequencerCall, facts: SequencerFacts): Promise<AuthorizationResult>;

    /** Aligned to `frames` by index; a frame whose evaluation throws is captured, not thrown. */
    checkFrames(subject: S, frames: SequencerFrame[], facts: SequencerFacts): Promise<FrameEvaluation[]>;

    checkDeployment(subject: S, from: Address): Promise<AuthorizationResult>;
}

// Composite keys for matching prefetched permission rows to frames in memory.
// Addresses and selectors are compared case-insensitively.
const contractPermissionKey = (address: string, selector: string) =>
    `${address.toLowerCase()}|${selector.toLowerCase()}`;
const templatePermissionKey = (templateId: number, selector: string) => `${templateId}|${selector.toLowerCase()}`;

/** Outcome of an argument-restriction check. `decode_failed` maps to its own rule id. */
type ArgumentCheckOutcome = 'allowed' | 'denied' | 'decode_failed';

// Every restricted argument must be the acting address, not any wallet of the user.
// An undecodable payload is `decode_failed`, denied under its own rule id.
function refusedSigner(subject: User): AuthorizationResult | undefined {
    if (belongsToDeletedOrganization(subject)) {
        return { authorized: false, ruleId: 'user.organization_deleted' };
    }
    if (subject.suspendedAt !== null) {
        return { authorized: false, ruleId: 'user.suspended' };
    }
    return undefined;
}

function checkArgumentRestrictions(
    restrictions: { argumentIndex: number }[],
    actingAddress: ChainAddress,
    payload: unknown,
    fn: InterfaceFunction
): ArgumentCheckOutcome {
    const args = fn.decodeArguments(payload);
    if (args === null) return 'decode_failed';

    const { addresses } = selectedChain();
    const allMatch = restrictions.every(({ argumentIndex }) => {
        const value = addresses.schema.safeParse(args[argumentIndex]);
        return value.success && addresses.equals(actingAddress, value.data);
    });
    return allMatch ? 'allowed' : 'denied';
}

type InterfaceSource = () => string | undefined | Promise<string | undefined>;

// A rule is read with the interface it was written against first: a template rule with its template's.
async function resolveFunction(
    abis: { contract: InterfaceSource; template: InterfaceSource },
    isContractPermission: boolean,
    action: ChainAction
): Promise<InterfaceFunction> {
    const { contracts } = selectedChain();
    const sources = isContractPermission ? [abis.contract, abis.template] : [abis.template, abis.contract];
    const found = await findRuleFunction(
        action,
        sources.map((source) => async () => {
            const abi = await source();
            return abi === undefined ? undefined : contracts.parse(abi);
        })
    );
    if (found === undefined) {
        throw new Error('unknown method');
    }
    return found.fn;
}

export class AuthorizationService implements MethodAuthorizer, SequencerAuthorizer<UserWithRoles> {
    private repos: Repositories;
    private multiOrgEnabled: boolean;
    private allowUmbrellaSystemReads: boolean;

    constructor({ repos, multiOrgEnabled = false, allowUmbrellaSystemReads = false }: Deps) {
        this.repos = repos;
        this.multiOrgEnabled = multiOrgEnabled;
        this.allowUmbrellaSystemReads = allowUmbrellaSystemReads;
    }

    resolveSigner(address: Address): Promise<UserWithRoles | undefined> {
        return this.repos.users.findByAddressWithRoles(address);
    }

    checkSigner(subject: UserWithRoles): Promise<AuthorizationResult | undefined> {
        return Promise.resolve(refusedSigner(subject));
    }

    checkTransfer(subject: UserWithRoles, to: Address): Promise<AuthorizationResult> {
        return Promise.resolve(
            isWatchdog(subject)
                ? decideWatchdogTransfer(subject.wallets, to)
                : { authorized: true, ruleId: 'transfer.native.allow' }
        );
    }

    checkCall(subject: UserWithRoles, call: SequencerCall, facts: SequencerFacts): Promise<AuthorizationResult> {
        return this.checkMethodAuthorizationForUser({
            fromAddress: facts.from,
            user: subject,
            contractAddress: call.contractAddress,
            calldata: call.calldata,
            accessTypeCheck: facts.accessType
        });
    }

    checkFrames(subject: UserWithRoles, frames: SequencerFrame[], facts: SequencerFacts): Promise<FrameEvaluation[]> {
        return this.checkUserAuthorizationForCalls({
            fromAddress: facts.from,
            user: subject,
            calls: frames,
            accessTypeCheck: facts.accessType
        });
    }

    checkDeployment(subject: UserWithRoles, from: Address): Promise<AuthorizationResult> {
        return Promise.resolve(this.checkDeploymentAuthorization({ from, user: subject }));
    }

    async checkForTenant(
        tenantId: string,
        fromAddress: Hex,
        contractAddress: Hex,
        calldata: Hex,
        accessType: MethodAccessType,
        context: AuthorizationRequestContext = {}
    ): Promise<AuthorizationResult> {
        return this.forTenantWallet(tenantId, fromAddress, (user) =>
            this.checkMethodAuthorizationForUser({
                ...context,
                fromAddress,
                user,
                contractAddress,
                calldata,
                accessTypeCheck: accessType
            })
        );
    }

    checkActionForTenant(
        tenantId: string,
        request: Omit<ActionAuthorizationRequest, 'user'>
    ): Promise<AuthorizationResult> {
        return this.forTenantWallet(tenantId, request.actor, (user) => this.checkActionForUser({ ...request, user }));
    }

    private async forTenantWallet(
        tenantId: string,
        address: ChainAddress,
        decide: (user: User) => Promise<AuthorizationResult>
    ): Promise<AuthorizationResult> {
        const belongs = await this.repos.tenants.isAddressAssociatedToTenant(tenantId, address);
        if (!belongs) {
            return { authorized: false, ruleId: 'tenant.not_associated' };
        }

        const user = await this.repos.users.findByAddress(address);

        if (!user) {
            return { authorized: false, ruleId: 'user.not_found' };
        }

        return decide(user);
    }

    async checkMethodAuthorizationForUser({
        fromAddress,
        user,
        contractAddress,
        calldata,
        accessTypeCheck,
        rpcMethod
    }: MethodAuthorizationRequest): Promise<AuthorizationResult> {
        if (isWatchdog(user)) {
            return decideWatchdogCall(user.wallets, { from: fromAddress, contractAddress, calldata });
        }

        const selector = size(calldata) === 0 ? '0x' : extractSelector(calldata);
        const domainReadWithoutFrom =
            fromAddress === undefined &&
            rpcMethod === 'eth_call' &&
            accessTypeCheck === 'read' &&
            areHexEqual(calldata, EIP712_DOMAIN_SELECTOR);

        // Step 1: Verify that the wallet address is assigned to the given user
        if (!domainReadWithoutFrom && (!fromAddress || !userHasWallet(user, fromAddress))) {
            return { authorized: false, ruleId: 'wallet.not_owned_by_user' };
        }

        return this.decideCall({
            actor: fromAddress,
            user,
            target: contractAddress,
            action: selector,
            payload: calldata,
            accessTypeCheck
        });
    }

    async checkActionForUser({
        actor,
        user,
        target,
        action,
        payload,
        accessTypeCheck
    }: ActionAuthorizationRequest): Promise<AuthorizationResult> {
        // Permission rows never apply to the watchdog, and its grant reads EVM calldata.
        if (isWatchdog(user)) {
            return WATCHDOG_NOT_GRANTED;
        }
        // A chain with no admit step has only this check, so it refuses the signer as admit does.
        const refused = refusedSigner(user);
        if (refused !== undefined) {
            return refused;
        }
        if (!userHasWallet(user, actor)) {
            return { authorized: false, ruleId: 'wallet.not_owned_by_user' };
        }

        return this.decideCall({ actor, user, target, action, payload, accessTypeCheck });
    }

    private async decideCall({
        actor,
        user,
        target,
        action,
        payload,
        accessTypeCheck
    }: Omit<ActionAuthorizationRequest, 'actor'> & { actor: ChainAddress | undefined }): Promise<AuthorizationResult> {
        // Step 2: Get the contract to check if it has a template and which organization owns it
        const contract = await this.repos.db.query.contractsTable.findFirst({
            where: (f, { eq }) => eq(f.contractAddress, target),
            columns: { contractAddress: true, templateId: true, organizationId: true }
        });

        // Step 3: Query both contract permission and template permission
        const [contractPermission] = await this.repos.db
            .select()
            .from(contractFunctionPermissionsTable)
            .where(
                and(
                    eq(contractFunctionPermissionsTable.contractAddress, target),
                    eq(contractFunctionPermissionsTable.methodSelector, action)
                )
            );

        let templatePermission = null;
        if (contract?.templateId) {
            [templatePermission] = await this.repos.db
                .select()
                .from(contractTemplatePermissionsTable)
                .where(
                    and(
                        eq(contractTemplatePermissionsTable.templateId, contract.templateId),
                        eq(contractTemplatePermissionsTable.methodSelector, action)
                    )
                );
        }

        // Step 4: Determine which permission to use (contract overrides template)
        const permission = contractPermission ?? templatePermission;

        // Apply the rule-type decision, resolving roles and argument
        // restrictions against the DB on demand (only the rule types that need
        // them trigger a read).
        return this.decidePermission({
            user,
            permission: permission ?? undefined,
            isContractPermission: !!contractPermission,
            contract,
            selector: action,
            accessTypeCheck,
            roleOk: (perm, isContractPermission) => this.checkRoleAuthorization(user, perm.id, isContractPermission),
            argsOk: async (perm, isContractPermission) => {
                if (!actor) return 'denied';
                const fn = await this.functionFor(target, action, isContractPermission);
                return this.restrictArgument(perm.id, actor, isContractPermission, payload, fn);
            }
        });
    }

    /**
     * Decides a single method authorization from an already-resolved permission
     * row: applies the access-type check, organization scoping, and the
     * rule-type dispatch (public / checkRole / restrictArgument / their
     * combinations), returning the {@link AuthorizationResult}. The role and
     * argument-restriction checks are deferred to the caller-supplied `roleOk` /
     * `argsOk` resolvers, backed by a DB read or a prefetched lookup depending
     * on the caller, and are invoked only for the rule types that need them.
     */
    private async decidePermission(params: {
        user: User;
        permission: DecidablePermission | undefined;
        isContractPermission: boolean;
        contract: RegisteredContract | undefined;
        selector: ChainAction;
        accessTypeCheck: AccessTypeCheck;
        umbrellaCovered?: boolean;
        roleOk: (permission: DecidablePermission, isContractPermission: boolean) => Promise<boolean>;
        argsOk: (permission: DecidablePermission, isContractPermission: boolean) => Promise<ArgumentCheckOutcome>;
    }): Promise<AuthorizationResult> {
        const {
            user,
            permission,
            isContractPermission,
            contract,
            selector,
            accessTypeCheck,
            umbrellaCovered,
            roleOk,
            argsOk
        } = params;

        // A dead org's id still matches its contracts', so the org check below would allow.
        if (belongsToDeletedOrganization(user)) {
            return { authorized: false, ruleId: 'user.organization_deleted' };
        }

        if (contract?.organizationId && isReservedContractAddress(contract.contractAddress)) {
            return { authorized: false, ruleId: 'permission.missing' };
        }

        // Apply umbrella isolation before any explicit grant. A flag mismatch with judge falls
        // back to normal authorization instead of waiving permission checks.
        if (umbrellaCovered && this.multiOrgEnabled) {
            const decision = await this.decideUnderUmbrella({
                user,
                contract,
                permission,
                isContractPermission,
                argsOk
            });
            if (
                !decision.authorized ||
                !contract ||
                canInheritSystemContractUmbrella(contract.contractAddress, selector, this.allowUmbrellaSystemReads)
            ) {
                return decision;
            }
            // Unlisted methods need their own permission after the umbrella's stricter org/argument checks.
        }

        // Step 5: If no permission exists at all, return unauthorized
        if (!permission) {
            return { authorized: false, ruleId: 'permission.missing' };
        }

        // Step 6: Verify if permission is the same as the access type requested
        // Note that in this case, write implies read
        if (accessTypeCheck !== 'unenforced') {
            const validAccessType =
                permission.accessType === accessTypeCheck ||
                (permission.accessType === 'write' && accessTypeCheck === 'read');
            if (!validAccessType) {
                return { authorized: false, ruleId: 'permission.access_type_mismatch' };
            }
        }

        // Step 7: Organization scoping. Only enforced while the MULTI_ORG_ENABLED feature flag is
        // on. When the target contract belongs to an organization and the matched permission is
        // org-only (the column default), only users in that same organization may call it: users
        // from another organization and zone users (no organization) are both denied. Permissions
        // with `organizationOnly: false` and zone-level contracts (no owner org) stay unscoped.
        if (this.multiOrgEnabled && contract?.organizationId && permission.organizationOnly) {
            if (user.organizationId !== contract.organizationId) {
                return { authorized: false, ruleId: 'permission.org_mismatch' };
            }
        }

        // Step 8: Route to appropriate authorization method based on rule type.
        // `isUmbrella` is attached only on allow and only when the row has the
        // toggle set. Judge reads it to skip child-frame recursion.
        const allow = (ruleId: RuleId): AuthorizationResult =>
            permission.isUmbrella ? { authorized: true, ruleId, isUmbrella: true } : { authorized: true, ruleId };
        const restrict = (ruleId: RuleId): AuthorizationResult => ({ authorized: false, ruleId });
        switch (permission.ruleType) {
            case 'public':
                return allow('rule.public.allow');
            case 'checkRole': {
                const roleAllowed = await roleOk(permission, isContractPermission);
                return roleAllowed ? allow('rule.check_role.allow') : restrict('rule.check_role.deny');
            }
            case 'restrictArgument': {
                const args = await argsOk(permission, isContractPermission);
                if (args === 'allowed') {
                    return allow('rule.restrict_argument.allow');
                }
                return restrict(
                    args === 'decode_failed' ? 'rule.restrict_argument.decode_failed' : 'rule.restrict_argument.deny'
                );
            }
            case 'checkRoleOrRestrictArgument': {
                const [roleAllowed, args] = await Promise.all([
                    roleOk(permission, isContractPermission),
                    argsOk(permission, isContractPermission)
                ]);
                if (roleAllowed) {
                    return allow('rule.or.allow_role');
                }
                if (args === 'allowed') {
                    return allow('rule.or.allow_args');
                }
                return restrict(
                    args === 'decode_failed' ? 'rule.restrict_argument.decode_failed' : 'rule.or.deny_both'
                );
            }
            case 'checkRoleAndRestrictArgument': {
                const [roleAllowed, args] = await Promise.all([
                    roleOk(permission, isContractPermission),
                    argsOk(permission, isContractPermission)
                ]);
                if (!roleAllowed) {
                    return restrict('rule.and.deny_role');
                }
                if (args === 'allowed') {
                    return allow('rule.and.allow');
                }
                return restrict(
                    args === 'decode_failed' ? 'rule.restrict_argument.decode_failed' : 'rule.and.deny_args'
                );
            }
            default:
                return restrict('rule.unknown');
        }
    }

    /**
     * Evaluates umbrella inheritance for registered callees in the zone or the signer's organization.
     * Waives permission and role gates; argument checks run only for configured restriction rules.
     */
    private async decideUnderUmbrella(params: {
        user: User;
        contract: RegisteredContract | undefined;
        permission: DecidablePermission | undefined;
        isContractPermission: boolean;
        argsOk: (permission: DecidablePermission, isContractPermission: boolean) => Promise<ArgumentCheckOutcome>;
    }): Promise<AuthorizationResult> {
        const { user, contract, permission, isContractPermission, argsOk } = params;

        if (contract === undefined) {
            return { authorized: false, ruleId: 'permission.missing' };
        }

        // Unconditional, ignoring the row's organizationOnly: with the role gate waived below,
        // a shared row would hand a peer organization the method, and an umbrella cannot consent
        // on another organization's behalf. The method stays reachable by direct call.
        if (contract.organizationId !== null && contract.organizationId !== user.organizationId) {
            return { authorized: false, ruleId: 'permission.org_mismatch' };
        }
        if (permission === undefined) {
            return { authorized: true, ruleId: 'judge.allow' };
        }

        switch (permission.ruleType) {
            case 'public':
            case 'checkRole':
                return { authorized: true, ruleId: 'judge.allow' };
            case 'restrictArgument':
            case 'checkRoleOrRestrictArgument':
            case 'checkRoleAndRestrictArgument': {
                // The role side is waived either way: an OR rule has to hold on its argument
                // branch alone, and an AND rule degrades to its argument branch. A role holder
                // can still reach the method by calling it directly.
                const args = await argsOk(permission, isContractPermission);
                if (args === 'allowed') {
                    return { authorized: true, ruleId: 'judge.allow' };
                }
                return {
                    authorized: false,
                    ruleId:
                        args === 'decode_failed'
                            ? 'rule.restrict_argument.decode_failed'
                            : 'rule.restrict_argument.deny'
                };
            }
            default:
                return { authorized: false, ruleId: 'rule.unknown' };
        }
    }

    /**
     * Batched authorization for many calls at once (the judge path). Decides every
     * call against the same per-method rules as {@link checkMethodAuthorizationForUser},
     * but collapses the per-call DB reads into a handful of set-based queries, so
     * judge cost scales with call-tree depth rather than call count. Results align
     * to `calls` by index.
     *
     * Per-call evaluation throws (ABI lookup failures, unknown selector) are captured
     * per item rather than propagated, so judge can re-throw them in pre-order
     * instead of failing the whole batch.
     */
    async checkUserAuthorizationForCalls(params: {
        fromAddress: Address | undefined;
        user: User;
        calls: { contractAddress: Address; calldata: Hex; umbrellaCovered?: boolean }[];
        accessTypeCheck: AccessTypeCheck;
    }): Promise<FrameEvaluation[]> {
        const { fromAddress, user, calls, accessTypeCheck } = params;
        if (calls.length === 0) return [];

        if (isWatchdog(user)) {
            return calls.map((call) => ({
                kind: 'result',
                result: decideWatchdogFrame(user.wallets, { from: fromAddress, ...call }, this.allowUmbrellaSystemReads)
            }));
        }

        if (!fromAddress || !userHasWallet(user, fromAddress)) {
            return calls.map(() => ({
                kind: 'result',
                result: { authorized: false, ruleId: 'wallet.not_owned_by_user' }
            }));
        }

        // Capture selector-extraction throws per call (see the pre-order note
        // above) instead of aborting the whole batch.
        const selectorResults = calls.map((it) => {
            try {
                return {
                    ok: true as const,
                    selector: size(it.calldata) === 0 ? ('0x' as Hex) : extractSelector(it.calldata)
                };
            } catch (error) {
                return { ok: false as const, error };
            }
        });

        const ctx = await this.fetchCallContext(calls.map((c) => c.contractAddress));

        // Resolve the matched permission per call (contract overrides template).
        // A call whose selector failed to parse matches nothing and is surfaced
        // as an error below.
        const matched = calls.map((it, i) => {
            const sel = selectorResults[i]!;
            if (!sel.ok) {
                return { permission: undefined, isContractPermission: false };
            }
            const contractPerm = ctx.contractPermByKey.get(contractPermissionKey(it.contractAddress, sel.selector));
            if (contractPerm) {
                return { permission: contractPerm as DecidablePermission, isContractPermission: true };
            }
            const contract = ctx.contractByAddr.get(it.contractAddress.toLowerCase());
            if (contract?.templateId != null) {
                const tplPerm = ctx.templatePermByKey.get(templatePermissionKey(contract.templateId, sel.selector));
                if (tplPerm) {
                    return { permission: tplPerm as DecidablePermission, isContractPermission: false };
                }
            }
            return { permission: undefined, isContractPermission: false };
        });

        const rules = await this.fetchCallRuleData(matched, user);

        // Decide each call in memory against the prefetched rows.
        return Promise.all(
            calls.map(async (it, i): Promise<FrameEvaluation> => {
                const sel = selectorResults[i]!;
                if (!sel.ok) {
                    return { kind: 'error', error: sel.error };
                }
                const selector = sel.selector;
                const m = matched[i]!;
                const contract = ctx.contractByAddr.get(it.contractAddress.toLowerCase());
                try {
                    const result = await this.decidePermission({
                        user,
                        permission: m.permission,
                        isContractPermission: m.isContractPermission,
                        contract,
                        selector,
                        accessTypeCheck,
                        umbrellaCovered: it.umbrellaCovered,
                        roleOk: (perm, isContractPermission) =>
                            Promise.resolve(
                                (isContractPermission ? rules.contractRoleSet : rules.templateRoleSet).has(perm.id)
                            ),
                        argsOk: async (perm, isContractPermission) => {
                            const restrictions =
                                (isContractPermission ? rules.contractArgMap : rules.templateArgMap).get(perm.id) ?? [];
                            const fn = await resolveFunction(
                                {
                                    contract: () => contract?.abi,
                                    template: () =>
                                        contract?.templateId != null
                                            ? ctx.templateAbiById.get(contract.templateId)
                                            : undefined
                                },
                                isContractPermission,
                                selector
                            );
                            return checkArgumentRestrictions(restrictions, fromAddress, it.calldata, fn);
                        }
                    });
                    return { kind: 'result', result };
                } catch (error) {
                    return { kind: 'error', error };
                }
            })
        );
    }

    /**
     * Prefetches the per-call context for {@link checkUserAuthorizationForCalls}:
     * the contract row, template ABI, and contract/template permission rows for
     * every distinct call address, via set-based `IN (...)` queries (chunked
     * under the Postgres bound-parameter limit) and keyed for in-memory matching.
     */
    private async fetchCallContext(addresses: Address[]) {
        // Many calls in a multicall hit the same target, so collapse repeats
        // before querying: `IN (...)` is set membership and the results are
        // keyed into maps anyway, so duplicates only inflate the bound-parameter
        // list and chunk count.
        const uniqueAddresses = [...new Set(addresses)];

        const contractRows = await fetchChunked(uniqueAddresses, (chunk) =>
            this.repos.db
                .select({
                    contractAddress: contractsTable.contractAddress,
                    templateId: contractsTable.templateId,
                    organizationId: contractsTable.organizationId,
                    abi: contractsTable.abi
                })
                .from(contractsTable)
                .where(inArray(contractsTable.contractAddress, chunk))
        );
        const contractByAddr = new Map(contractRows.map((c) => [c.contractAddress.toLowerCase(), c]));

        const templateIds = [
            ...new Set(contractRows.map((c) => c.templateId).filter((id): id is number => id !== null))
        ];
        const templateRows = await fetchChunked(templateIds, (chunk) =>
            this.repos.db
                .select({ id: contractTemplatesTable.id, abi: contractTemplatesTable.abi })
                .from(contractTemplatesTable)
                .where(inArray(contractTemplatesTable.id, chunk))
        );
        const templateAbiById = new Map(templateRows.map((t) => [t.id, t.abi]));

        const contractPermRows = await fetchChunked(uniqueAddresses, (chunk) =>
            this.repos.db
                .select()
                .from(contractFunctionPermissionsTable)
                .where(inArray(contractFunctionPermissionsTable.contractAddress, chunk))
        );
        const contractPermByKey = new Map(
            contractPermRows.map((p) => [contractPermissionKey(p.contractAddress, p.methodSelector), p])
        );

        const templatePermRows = await fetchChunked(templateIds, (chunk) =>
            this.repos.db
                .select()
                .from(contractTemplatePermissionsTable)
                .where(inArray(contractTemplatePermissionsTable.templateId, chunk))
        );
        const templatePermByKey = new Map(
            templatePermRows.map((p) => [templatePermissionKey(p.templateId, p.methodSelector), p])
        );

        return { contractByAddr, templateAbiById, contractPermByKey, templatePermByKey };
    }

    /**
     * Batches the role and argument-restriction reads for the matched
     * permissions, bucketed by rule type and contract-vs-template. Returns the
     * role sets (permission ids satisfied by one of the signer's roles) and the
     * argument-restriction maps (permission id to restricted argument indices).
     */
    private async fetchCallRuleData(
        matched: { permission: DecidablePermission | undefined; isContractPermission: boolean }[],
        user: User
    ) {
        const needsRole = (rt: string) =>
            rt === 'checkRole' || rt === 'checkRoleOrRestrictArgument' || rt === 'checkRoleAndRestrictArgument';
        const needsArgs = (rt: string) =>
            rt === 'restrictArgument' || rt === 'checkRoleOrRestrictArgument' || rt === 'checkRoleAndRestrictArgument';

        const contractRolePermIds: number[] = [];
        const templateRolePermIds: number[] = [];
        const contractArgPermIds: number[] = [];
        const templateArgPermIds: number[] = [];
        for (const m of matched) {
            if (!m.permission) continue;
            if (needsRole(m.permission.ruleType)) {
                (m.isContractPermission ? contractRolePermIds : templateRolePermIds).push(m.permission.id);
            }
            if (needsArgs(m.permission.ruleType)) {
                (m.isContractPermission ? contractArgPermIds : templateArgPermIds).push(m.permission.id);
            }
        }

        const userRoleIds = user.roles.map((r) => r.id);
        const db = this.repos.db;
        const [contractRoleSet, templateRoleSet, contractArgMap, templateArgMap] = await Promise.all([
            fetchRoleSet(db, contractFunctionPermissionRolesTable, contractRolePermIds, userRoleIds),
            fetchRoleSet(db, contractTemplatePermissionRolesTable, templateRolePermIds, userRoleIds),
            fetchArgMap(db, argumentRestrictionsTable, contractArgPermIds),
            fetchArgMap(db, contractTemplateArgumentRestrictionsTable, templateArgPermIds)
        ]);
        return { contractRoleSet, templateRoleSet, contractArgMap, templateArgMap };
    }

    /**
     * Checks whether the given user may deploy contracts.
     *
     * Mirrors the RPC-path check (`RpcAuthorizer.hasDeploymentPermission` +
     * `checkAddressOwnership`) but takes the signer's user directly instead of
     * reading from a request-scoped auth context. Used by the `/admit` policy
     * route when the tx is a contract creation (`to` absent on the wire).
     */
    checkDeploymentAuthorization({
        from,
        user
    }: {
        from: Address | undefined;
        user: UserWithRoles;
    }): AuthorizationResult {
        if (isWatchdog(user)) {
            return WATCHDOG_NOT_GRANTED;
        }
        if (!from || !userHasWallet(user, from)) {
            return { authorized: false, ruleId: 'deploy.address_not_owned' };
        }
        // Deployment has no contract to scope against, so it never reaches decidePermission's gate.
        if (belongsToDeletedOrganization(user)) {
            return { authorized: false, ruleId: 'user.organization_deleted' };
        }
        const hasPermission = user.roles.some((r) => r.systemPermissions?.includes('contract_deployment'));
        if (!hasPermission) {
            return { authorized: false, ruleId: 'deploy.permission_missing' };
        }
        return { authorized: true, ruleId: 'deploy.allow' };
    }

    /**
     * Checks authorization for role-based permissions
     */
    private async checkRoleAuthorization(
        user: User,
        permissionId: number,
        isContractPermission: boolean
    ): Promise<boolean> {
        if (isContractPermission) {
            const permissionRoles = await this.repos.db
                .select()
                .from(contractFunctionPermissionRolesTable)
                .where(
                    and(
                        eq(contractFunctionPermissionRolesTable.permissionId, permissionId),
                        inArray(
                            contractFunctionPermissionRolesTable.roleId,
                            user.roles.map((r) => r.id)
                        )
                    )
                );
            return permissionRoles.length !== 0;
        } else {
            // Template permission
            const permissionRoles = await this.repos.db
                .select()
                .from(contractTemplatePermissionRolesTable)
                .where(
                    and(
                        eq(contractTemplatePermissionRolesTable.permissionId, permissionId),
                        inArray(
                            contractTemplatePermissionRolesTable.roleId,
                            user.roles.map((r) => r.id)
                        )
                    )
                );
            return permissionRoles.length !== 0;
        }
    }

    async restrictArgument(
        permissionId: number,
        actingAddress: ChainAddress,
        isContractPermission: boolean,
        payload: unknown,
        fn: InterfaceFunction
    ): Promise<ArgumentCheckOutcome> {
        const restrictions = isContractPermission
            ? await this.repos.db.query.argumentRestrictionsTable.findMany({
                  where: (f, { eq }) => eq(f.permissionId, permissionId),
                  columns: { argumentIndex: true }
              })
            : await this.repos.db.query.contractTemplateArgumentRestrictionsTable.findMany({
                  where: (f, { eq }) => eq(f.permissionId, permissionId),
                  columns: { argumentIndex: true }
              });

        return checkArgumentRestrictions(restrictions, actingAddress, payload, fn);
    }

    private async functionFor(
        contractAddress: ChainAddress,
        action: ChainAction,
        isContractPermission: boolean
    ): Promise<InterfaceFunction> {
        const contract = await this.repos.db.query.contractsTable.findFirst({
            where: (f, { eq }) => eq(f.contractAddress, contractAddress),
            columns: { abi: true, templateId: true }
        });

        if (contract === undefined) {
            throw new EntityNotFound('Contract', { address: contractAddress });
        }

        return resolveFunction(
            {
                contract: () => contract.abi,
                template: async () => {
                    const { templateId } = contract;
                    if (templateId === null) return undefined;
                    const template = await this.repos.db.query.contractTemplatesTable.findFirst({
                        where: (f, { eq }) => eq(f.id, templateId),
                        columns: { abi: true }
                    });
                    return template?.abi;
                }
            },
            isContractPermission,
            action
        );
    }
}
