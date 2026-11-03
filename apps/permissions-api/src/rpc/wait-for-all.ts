/** Keep upstream work inside its caller's concurrency reservation, even when a sibling rejects. */
export async function waitForAll<T extends readonly unknown[] | []>(
    values: T
): Promise<{ -readonly [P in keyof T]: Awaited<T[P]> }> {
    try {
        return await Promise.all(values);
    } finally {
        await Promise.allSettled(values);
    }
}
