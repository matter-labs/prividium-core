import { BAD_RPC_PARAMS_ERROR_CODE } from '#rpc/constants';
import type { JsonRpcError } from '#rpc/json-rpc';
import type { TargetRpcCallError } from './target-rpc';

const BLOCK_ID = '0x[0-9a-f]{1,16}|(?:canonical )?hash 0x[0-9a-f]{64}|latest|earliest|pending|safe|finalized';

const DATA_FREE_MESSAGES = [
    /^Invalid params$/,
    /^block not found$/,
    new RegExp(`^block \`(?:${BLOCK_ID})\` not found$`),
    /^query exceeds max block range \d+$/,
    /^log filter exceeds the limit of \d+ addresses or topics per position$/
];

// The node counts logs before the proxy filters them, so its count and retry range describe other users' activity.
const MAX_RESULTS_MESSAGE = /^query exceeds max results \d+, retry with the range \d+-\d+$/;

export function publicNodeError(error: TargetRpcCallError): JsonRpcError | undefined {
    if (error.code !== BAD_RPC_PARAMS_ERROR_CODE) {
        return undefined;
    }
    if (DATA_FREE_MESSAGES.some((pattern) => pattern.test(error.responseMessage))) {
        return { code: error.code, message: error.responseMessage };
    }
    if (MAX_RESULTS_MESSAGE.test(error.responseMessage)) {
        return { code: error.code, message: 'query returned too many results, narrow the block range' };
    }
    return undefined;
}
