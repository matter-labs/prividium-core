import { type ChainAction, type ContractInterface, type InterfaceFunction, selectedChain } from '@repo/api-kit';

export type InterfaceLoader = () => ContractInterface | undefined | Promise<ContractInterface | undefined>;

export async function findRuleFunction(
    action: ChainAction,
    interfaces: readonly InterfaceLoader[]
): Promise<{ fn: InterfaceFunction; from?: ContractInterface } | undefined> {
    for (const load of interfaces) {
        const from = await load();
        const fn = from?.function(action);
        if (fn !== undefined) {
            return { fn, from };
        }
    }
    const operation = selectedChain().contracts.operation(action);
    return operation === undefined ? undefined : { fn: operation };
}
