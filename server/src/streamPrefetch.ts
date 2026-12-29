/**
 * Bounded parallel chunk prefetch helper (inspired by Teldrive's download-read-parallel).
 * Fetches up to `parallel` chunks ahead of the current consumer position, while
 * always yielding chunks strictly in sequential order.
 */
export async function* prefetchOrderedChunks<T>(
  indices: number[],
  fetchOne: (index: number) => Promise<T>,
  parallel = 3,
): AsyncGenerator<{ index: number; value: T }, void, unknown> {
  const concurrency = Math.max(1, Math.min(8, Math.floor(parallel)));
  if (indices.length === 0) return;

  const inflight = new Map<number, Promise<T>>();
  let nextToStart = 0;

  const fillWindow = () => {
    while (inflight.size < concurrency && nextToStart < indices.length) {
      const idx = indices[nextToStart++]!;
      const p = fetchOne(idx);
      // Prevent unhandled rejection before consumer awaits this index.
      p.catch(() => {});
      inflight.set(idx, p);
    }
  };

  fillWindow();

  for (const idx of indices) {
    const p = inflight.get(idx);
    if (!p) continue;
    const value = await p;
    inflight.delete(idx);
    fillWindow();
    yield { index: idx, value };
  }
}
