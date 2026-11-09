import type * as z from 'zod/v4';

/** An address on the deployment's chain. One address can have several spellings: compare with `areChainAddressesEqual`. */
export type ChainAddress = string;

export interface AddressCodec {
    /** Parses request input into the canonical form, the one spelling of an address; refuses anything else. */
    readonly schema: z.ZodType<ChainAddress, string>;
    /** Matches every canonical address `schema` and `fromBytes` produce. */
    readonly pattern: RegExp;
    /** True for two spellings of one address; two canonical addresses are equal as strings. */
    equals(a: ChainAddress, b: ChainAddress): boolean;
    /** Throws a ZodError for anything that is not an address on this chain, which the API answers with a 400. */
    toBytes(address: ChainAddress): Uint8Array;
    /** Returns the canonical form. */
    fromBytes(bytes: Uint8Array): ChainAddress;
    // Set when the canonical form is this prefix and the bytes in hex, so a search matches part of an address.
    readonly hexPrefix?: string;
}

// What a rule names on a contract, in the chain's own terms: a function selector on EVM.
export type ChainAction = string;

export interface ActionCodec {
    // Parses request input into the canonical form; two canonical actions are equal as strings.
    readonly schema: z.ZodType<ChainAction, string>;
    // Matches every canonical action `schema` and `fromBytes` produce.
    readonly pattern: RegExp;
    toBytes(action: ChainAction): Uint8Array;
    fromBytes(bytes: Uint8Array): ChainAction;
}

export interface InterfaceFunction {
    readonly arity: number;
    // Null when the payload is not a call of this function; the caller checks the contract it targets.
    decodeArguments(payload: unknown): readonly unknown[] | null;
}

// A parsed interface document, in the chain's own format: an ABI on EVM.
export interface ContractInterface {
    function(action: ChainAction): InterfaceFunction | undefined;
    // `fn` belongs to another interface, such as the template's.
    documentWith(fn: InterfaceFunction): string;
    // Callable functions and the other entries a caller may see, never events; `template` fills what this one lacks.
    visibleEntries(callable: (action: ChainAction) => boolean, template?: ContractInterface): unknown[];
}

export interface ContractCodec {
    readonly actions: ActionCodec;
    // One entry `visibleEntries` returns, as a response documents it.
    readonly entrySchema: z.ZodType;
    // Throws an InvalidInputError for a document that is not an interface on this chain.
    parse(document: string): ContractInterface;
    // `signature` is the form to store; throws an InvalidInputError for text naming no action.
    parseSignature(text: string): { action: ChainAction; signature: string };
    // An action of the chain itself, which every contract has; a function of that name in the contract's or its
    // template's interface comes first.
    operation(action: ChainAction): InterfaceFunction | undefined;
}

/** What the chain supports of the core's optional machinery; boot refuses settings that need more. */
export type ChainCapabilities = {
    /** Users sign in with wallets of this chain, and wallet lists in the configuration name its addresses. */
    readonly walletSignIn: boolean;
    readonly faucet: boolean;
    /** The chain calls back to /admit and /judge to check each transaction before including it. */
    readonly sequencerCallbacks: boolean;
    /** The node serves the proofs and tracers the disclosure RPC methods are built on. */
    readonly disclosureMethods: boolean;
};

// A contract the chain declares at an address its network fixes; boot registers it.
export type SystemContract = {
    readonly address: ChainAddress;
    readonly name: string;
    readonly description: string | null;
    readonly abi: string;
    readonly discloseBytecode: boolean;
    readonly discloseErc20TotalSupply: boolean;
    // Function signatures boot opens with a public rule when it first registers the contract; admins own the rules after.
    readonly publicFunctions?: readonly string[];
};

export interface ChainDefinition {
    /** The module's name; a shipped id never changes. */
    readonly id: string;
    readonly addresses: AddressCodec;
    readonly contracts: ContractCodec;
    readonly capabilities: ChainCapabilities;
    readonly systemContracts: readonly SystemContract[];
}

export interface ChainNode {
    /** False when nothing is deployed there; rejects only when the chain cannot answer. */
    contractExists(address: ChainAddress): Promise<boolean>;
    /** True when the chain has never seen the account, so it can be bound to a user as a fresh wallet. */
    accountIsUnused(address: ChainAddress): Promise<boolean>;
}

export interface Chain extends ChainDefinition, ChainNode {}

export type ChainEnv = Readonly<Record<string, string | undefined>>;

declare const chainTypeBrand: unique symbol;
/** A `TARGET_CHAIN_TYPE` value a registered module serves; only the core's chain registry creates one. */
export type ChainType = string & { readonly [chainTypeBrand]: true };

export interface ChainModule<T extends string = string, C extends Chain = Chain> {
    readonly id: string;
    /** The `TARGET_CHAIN_TYPE` values this module serves; a shipped value never changes. */
    readonly chainTypes: readonly T[];
    /** Reads the module's settings from `env` and connects to the node; `chainType` is one of `chainTypes`. */
    connect(options: { nodeUrl: string; chainType: T; env: ChainEnv }): Promise<C>;
}

/**
 * Registers a module without loading it: it loads only once `TARGET_CHAIN_TYPE` names one of its chain types, so
 * other deployments never load its code or dependencies.
 */
export interface ChainModuleRef<C extends Chain = Chain> {
    readonly id: string;
    /** Repeated here, so the core maps a chain type to its module before loading any. */
    readonly chainTypes: readonly string[];
    load(): Promise<ChainModule<string, C>>;
}
