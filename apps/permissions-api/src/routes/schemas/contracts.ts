import { interfaceEntrySchema, storedChainActionSchema } from '@repo/api-kit';
import { z } from 'zod/v4';
import { storedChainAddressSchema } from '#utils/schemas/address';

export const ContractAbiResponseSchema = z.object({
    contractAddress: storedChainAddressSchema,
    name: z.string().nullable(),
    abi: z.array(interfaceEntrySchema),
    functions: z.array(
        z.object({
            selector: storedChainActionSchema,
            signature: z.string(),
            name: z.string(),
            accessType: z.enum(['read', 'write'])
        })
    )
});

export type ContractAbiResponse = z.infer<typeof ContractAbiResponseSchema>;
