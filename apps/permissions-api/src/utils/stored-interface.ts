import { type ContractInterface, selectedChain } from '@repo/api-kit';
import { InvalidEntity, InvalidInputError } from '#utils/error-types';

export function parseStoredInterface(document: string): ContractInterface {
    try {
        return selectedChain().contracts.parse(document);
    } catch (error) {
        if (error instanceof InvalidInputError) {
            throw new InvalidEntity('Contract ABI is malformed (invalid structure)');
        }
        throw error;
    }
}
