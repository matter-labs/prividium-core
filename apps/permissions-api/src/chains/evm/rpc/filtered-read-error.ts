import { FilteredReadRpcError } from '#rpc/errors';
import { TargetRpcCallError } from './target-rpc';

/** Preserves node errors for filtered-read handlers while leaving other failures masked. */
export async function forwardFilteredReadNodeError<T>(call: () => Promise<T>): Promise<T> {
    try {
        return await call();
    } catch (error) {
        if (error instanceof TargetRpcCallError) {
            throw new FilteredReadRpcError(error.code, error.responseMessage, error.data, error);
        }
        throw error;
    }
}
