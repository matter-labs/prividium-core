import * as z from 'zod/v4';
import { selectedChain } from '../chain/selected-chain';

// An entry of a caller's view of a contract interface, in the selected chain's format.
export const interfaceEntrySchema = z.lazy(() => selectedChain().contracts.entrySchema);
