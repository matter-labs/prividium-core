/**
 * EIP-7966 sync-send timeout (4). Returned by the chain's
 * `eth_sendRawTransactionSync` when the tx is admitted to the mempool but
 * doesn't land in a block within the sync deadline. The tx may still mine;
 * callers should poll `eth_getTransactionReceipt`.
 */
export const EIP_7966_TIMEOUT_CODE = 4;

/**
 * Sequencer rate limit (-32005). The chain refused to admit the tx and asks the
 * caller to retry; `data.retryAfterMs` carries the suggested delay. Emitted for
 * both the request-rate and executed-gas limiters — the envelope does not say
 * which, and neither is a rejection of the tx itself.
 */
export const SEQUENCER_RATE_LIMIT_ERROR_CODE = -32005;

/**
 * Zeroed-out logsBloom value (256 bytes = 512 hex chars + '0x' prefix).
 * Used to redact bloom filter data from block and receipt responses
 * when the user does not have full read access, preventing information
 * leakage about emitted events and indexed topics.
 */
export const ZERO_LOGS_BLOOM =
    '0x00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000' as const;
