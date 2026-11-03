import * as z from 'zod/v4';
import { selectedChain } from '../chain/selected-chain';

// A request action in the selected chain's format, normalized to its canonical form.
export const chainActionSchema = z.lazy(() => selectedChain().contracts.actions.schema);

// A response action: checked against the selected chain's canonical form, never rewritten.
export const storedChainActionSchema = z.lazy(() => z.string().regex(selectedChain().contracts.actions.pattern));
