/** Run the existing sequential picker queue until a rate-limit rejection.
 * No timer, retry or change of network is attempted. */
export type UploadAttempt = "saved" | "rate-limited" | undefined;

export async function uploadBatchUntilLimited<T>(
  items: readonly T[],
  upload: (item: T, index: number) => Promise<UploadAttempt>,
) {
  let saved = 0;
  let attempted = 0;
  for (const [index, item] of items.entries()) {
    const result = await upload(item, index);
    attempted++;
    if (result === "saved") saved++;
    if (result === "rate-limited") return { saved, attempted, rateLimited: true };
  }
  return { saved, attempted, rateLimited: false };
}
