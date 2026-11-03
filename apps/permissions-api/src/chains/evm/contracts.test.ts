import { InvalidInputError } from '@repo/api-kit';
import { type Abi, encodeFunctionData, parseAbi, toFunctionSelector } from 'viem';
import { describe, expect, it } from 'vitest';
import { EVM_CONTRACTS } from './contracts';

const tokenAbi = parseAbi([
    'function transfer(address to, uint256 amount) returns (bool)',
    'function balanceOf(address owner) view returns (uint256)',
    'event Transfer(address indexed from, address indexed to, uint256 amount)',
    'error Unauthorized()'
]);
const transferSelector = toFunctionSelector('transfer(address,uint256)');
const balanceOfSelector = toFunctionSelector('balanceOf(address)');
const holder = '0x36615Cf349d7F6344891B1e7CA7C72883F5dc049';

const parse = (abi: Abi) => EVM_CONTRACTS.parse(JSON.stringify(abi));

describe('EVM contract interfaces', () => {
    describe('actions', () => {
        it('reads a selector in any letter case as its lowercase form', () => {
            expect(EVM_CONTRACTS.actions.schema.parse('0xA9059CBB')).toBe('0xa9059cbb');
        });

        it('stores a selector as its 4 bytes and receive() as none', () => {
            expect(EVM_CONTRACTS.actions.toBytes(transferSelector)).toEqual(Uint8Array.from([0xa9, 0x05, 0x9c, 0xbb]));
            expect(EVM_CONTRACTS.actions.toBytes('0x')).toHaveLength(0);
            expect(EVM_CONTRACTS.actions.fromBytes(Uint8Array.from([0xa9, 0x05, 0x9c, 0xbb]))).toBe(transferSelector);
            expect(EVM_CONTRACTS.actions.fromBytes(new Uint8Array())).toBe('0x');
        });

        it('refuses to store anything but a 4-byte selector', () => {
            expect(() => EVM_CONTRACTS.actions.toBytes('0xa9059c')).toThrow();
        });
    });

    describe('parse', () => {
        it.for([
            { what: 'not JSON', document: '{abi: true}' },
            { what: 'not an ABI', document: '[{"type":"invalidType","name":"x"}]' }
        ])('refuses a document that is $what', ({ document }) => {
            expect(() => EVM_CONTRACTS.parse(document)).toThrow(
                new InvalidInputError('Invalid ABI format - must be valid JSON encoded abi')
            );
        });

        it('finds a function by its selector, and receive() only where the ABI declares it', () => {
            expect(parse(tokenAbi).function(transferSelector)?.arity).toBe(2);
            expect(parse(tokenAbi).function('0xdeadbeef')).toBeUndefined();
            expect(parse(tokenAbi).function('0x')).toBeUndefined();
            expect(parse([{ type: 'receive', stateMutability: 'payable' }]).function('0x')?.arity).toBe(0);
        });

        it('has no operations of its own', () => {
            expect(EVM_CONTRACTS.operation(transferSelector)).toBeUndefined();
        });
    });

    describe('parseSignature', () => {
        it('names the selector and stores the signature as a function', () => {
            expect(EVM_CONTRACTS.parseSignature('transfer(address to, uint256 amount)')).toEqual({
                action: transferSelector,
                signature: 'function transfer(address to, uint256 amount)'
            });
        });

        it('names receive() by the empty selector', () => {
            expect(EVM_CONTRACTS.parseSignature('receive() external payable')).toEqual({
                action: '0x',
                signature: 'receive() external payable'
            });
        });

        it('refuses a signature that is not one', () => {
            expect(() => EVM_CONTRACTS.parseSignature('transfer(address')).toThrow(InvalidInputError);
        });
    });

    describe('decodeArguments', () => {
        const transfer = parse(tokenAbi).function(transferSelector)!;

        it('decodes a call to the function', () => {
            const calldata = encodeFunctionData({ abi: tokenAbi, functionName: 'transfer', args: [holder, 5n] });

            expect(transfer.decodeArguments(calldata)).toEqual([holder, 5n]);
        });

        it('decodes calldata written in upper case, found by an upper-case selector', () => {
            const calldata = encodeFunctionData({ abi: tokenAbi, functionName: 'transfer', args: [holder, 5n] });
            const upper = `0x${calldata.slice(2).toUpperCase()}`;

            expect(parse(tokenAbi).function(upper.slice(0, 10))?.decodeArguments(upper)).toEqual([holder, 5n]);
        });

        it('decodes nothing from a call to another function or from bytes that are not a call', () => {
            const balanceOf = encodeFunctionData({ abi: tokenAbi, functionName: 'balanceOf', args: [holder] });

            expect(transfer.decodeArguments(balanceOf)).toBeNull();
            expect(transfer.decodeArguments(transferSelector)).toBeNull();
            expect(transfer.decodeArguments('0xa9')).toBeNull();
            expect(transfer.decodeArguments('not hex')).toBeNull();
        });
    });

    it('adds a function of another interface to the document, after its own entries', () => {
        const balanceOf = parse(tokenAbi).function(balanceOfSelector)!;

        expect(JSON.parse(parse([tokenAbi[0]]).documentWith(balanceOf))).toEqual([tokenAbi[0], tokenAbi[1]]);
    });

    describe('visibleEntries', () => {
        it('keeps callable functions and errors, and never shows events', () => {
            const visible = parse(tokenAbi).visibleEntries((action) => action === transferSelector);

            expect(visible).toEqual([tokenAbi[0], tokenAbi[3]]);
        });

        it('fills what the contract lacks from its template, its own entries first', () => {
            const ownTransfer = parseAbi(['function transfer(address recipient, uint256 value) returns (bool)']);
            const visible = parse(ownTransfer).visibleEntries(() => true, parse(tokenAbi));

            expect(visible).toEqual([ownTransfer[0], tokenAbi[1], tokenAbi[3]]);
        });

        it('keeps one receive and one error of a name, its own first', () => {
            const receive = { type: 'receive', stateMutability: 'payable' } as const;
            const own = [
                ...parseAbi(['function transfer(address to, uint256 value)', 'error Unauthorized()']),
                receive
            ];
            const template = [
                ...parseAbi(['function balanceOf(address owner) view returns (uint256)', 'error Unauthorized()']),
                receive
            ];

            expect(parse(own).visibleEntries(() => true, parse(template))).toEqual([...own, template[0]]);
        });
    });
});
