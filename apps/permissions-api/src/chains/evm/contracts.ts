import type { ActionCodec, ChainAction, ContractCodec, ContractInterface, InterfaceFunction } from '@repo/api-kit';
import { decodeArgumentsWithinBudget } from '@repo/api-kit/argument-decoding';
import type { AbiReceive } from 'abitype';
import { Abi as AbiSchema } from 'abitype/zod';
import { type Abi, type AbiFunction, bytesToHex, type Hex, hexToBytes, isHex, size, toFunctionSelector } from 'viem';
import { z } from 'zod/v4';
import { calculateFunctionSelector, findAbiFnBySelector, normalizeFunctionSignature } from '#utils/abi';
import { InvalidInputError } from '#utils/error-types';
import { extractSelector } from '#utils/extract-selector';
import { hexSchema } from '#utils/schemas/hex-schema';

// receive() has no selector: it runs for a call without calldata.
const RECEIVE: ChainAction = '0x';

const selectorSchema = z
    .string()
    .regex(/^0x[a-fA-F0-9]{8}$/, 'Method selector must be a 4-byte hex string starting with 0x');

const EVM_ACTIONS: ActionCodec = {
    schema: hexSchema.transform((selector) => selector.toLowerCase()),
    pattern: /^0x[0-9a-fA-F]*$/,
    toBytes: (action) => (action === RECEIVE ? new Uint8Array() : hexToBytes(selectorSchema.parse(action) as Hex)),
    // Unchecked, so a malformed stored selector can still be read and fixed.
    fromBytes: (bytes) => (bytes.length === 0 ? RECEIVE : bytesToHex(bytes))
};

class EvmFunction implements InterfaceFunction {
    readonly arity: number;

    constructor(
        readonly action: ChainAction,
        readonly item: AbiFunction | AbiReceive
    ) {
        this.arity = item.type === 'function' ? item.inputs.length : 0;
    }

    decodeArguments(payload: unknown): readonly unknown[] | null {
        if (typeof payload !== 'string' || !isHex(payload)) {
            return null;
        }
        if (this.item.type === 'receive') {
            return size(payload) === 0 ? [] : null;
        }
        if (size(payload) < 4 || extractSelector(payload).toLowerCase() !== this.action) {
            return null;
        }
        return decodeArgumentsWithinBudget(this.item.inputs, payload);
    }
}

class EvmInterface implements ContractInterface {
    constructor(readonly abi: Abi) {}

    function(action: ChainAction): EvmFunction | undefined {
        if (action === RECEIVE) {
            const receive = this.abi.find((item): item is AbiReceive => item.type === 'receive');
            return receive && new EvmFunction(action, receive);
        }
        const item = findAbiFnBySelector(this.abi, action as Hex);
        return item && new EvmFunction(toFunctionSelector(item), item);
    }

    documentWith(fn: InterfaceFunction): string {
        return JSON.stringify([...this.abi, asEvm(fn, EvmFunction).item]);
    }

    visibleEntries(callable: (action: ChainAction) => boolean, template?: ContractInterface): unknown[] {
        const entries = template ? [...this.abi, ...this.undeclared(asEvm(template, EvmInterface).abi)] : this.abi;
        return entries.filter((item) => {
            if (item.type === 'function') {
                return callable(toFunctionSelector(item));
            }
            return item.type !== 'event';
        });
    }

    private undeclared(templateAbi: Abi): Abi {
        const selectors = new Set<string>();
        const errorNames = new Set<string>();
        for (const item of this.abi) {
            if (item.type === 'function') {
                selectors.add(toFunctionSelector(item));
            } else if (item.type === 'error') {
                errorNames.add(item.name);
            }
        }
        return templateAbi.filter((item) => {
            if (item.type === 'function') {
                return !selectors.has(toFunctionSelector(item));
            }
            if (item.type === 'error') {
                return !errorNames.has(item.name);
            }
            return !this.abi.some((own) => own.type === item.type);
        });
    }
}

function asEvm<T>(value: unknown, type: new (...args: never[]) => T): T {
    if (!(value instanceof type)) {
        throw new Error(`Expected an EVM ${type.name}`);
    }
    return value;
}

export const EVM_CONTRACTS: ContractCodec = {
    actions: EVM_ACTIONS,
    entrySchema: z.record(z.string(), z.unknown()),
    parse(document) {
        try {
            return new EvmInterface(AbiSchema.parse(JSON.parse(document)) as Abi);
        } catch {
            throw new InvalidInputError('Invalid ABI format - must be valid JSON encoded abi');
        }
    },
    parseSignature: (text) => ({
        action: calculateFunctionSelector(text),
        signature: normalizeFunctionSignature(text)
    }),
    operation: () => undefined
};
