/** Every selected file gets an explicit outcome. An aborted batch never starts another file. */
export type UploadOutcome =
  | { kind: "saved" }
  | { kind: "failed"; reason: string; halt?: boolean }
  | { kind: "skipped"; reason: string }
  | { kind: "canceled" };

export type UploadBatchItem = {
  index: number;
  name: string;
  size?: number;
} & (UploadOutcome | { kind: "not_started" });

export interface UploadBatchResult {
  saved: number;
  skipped: number;
  canceled: number;
  notStarted: number;
  failures: Array<{ name: string; reason: string }>;
  items: UploadBatchItem[];
  haltedReason?: string;
}

export async function runUploadQueue<T extends {name: string; size?: number}>(
  items: readonly T[],
  signal: AbortSignal,
  uploadOne: (item: T) => Promise<UploadOutcome>,
  onStart?: (index: number, item: T) => void,
): Promise<UploadBatchResult> {
  const result: UploadBatchResult = {
    saved: 0, skipped: 0, canceled: 0, notStarted: items.length, failures: [],
    items: items.map((item, index) => ({ index, name: item.name, size: item.size, kind: "not_started" })),
  };
  for (const [index, item] of items.entries()) {
    if (signal.aborted) break;
    onStart?.(index, item);
    result.notStarted--;
    let outcome: UploadOutcome;
    try {
      outcome = await uploadOne(item);
    } catch (err) {
      // "Stop after current" may race a real failure. Do not suppress that failure.
      outcome = err instanceof DOMException && err.name === "AbortError"
        ? { kind: "canceled" }
        : { kind: "failed", reason: err instanceof Error ? err.message : String(err) };
    }
    result.items[index] = { index, name: item.name, size: item.size, ...outcome };
    switch (outcome.kind) {
      case "saved": result.saved++; break;
      case "skipped": result.skipped++; break;
      case "canceled": result.canceled++; break;
      case "failed":
        result.failures.push({ name: item.name, reason: outcome.reason });
        if (outcome.halt) result.haltedReason = outcome.reason;
        break;
    }
    if (outcome.kind === "canceled" || result.haltedReason || signal.aborted) break;
  }
  return result;
}

export function summarizeUploadQueue(result: UploadBatchResult): string {
  const parts = [`${result.saved} saved`];
  if (result.failures.length) parts.push(`${result.failures.length} failed`);
  if (result.skipped) parts.push(`${result.skipped} skipped`);
  if (result.canceled) parts.push(`${result.canceled} canceled`);
  if (result.notStarted) parts.push(`${result.notStarted} not started`);
  return `Upload batch: ${parts.join(", ")}.`;
}

/** These failures apply to the session/server rather than a particular file. */
export function isRetryLaterUploadStatus(status: number): boolean {
  return status === 401 || status === 403 || status === 429 || status === 503 || status === 507;
}

export function createUploadBatchReport(result: UploadBatchResult): string {
  return JSON.stringify({
    formatVersion: 1,
    generatedAt: new Date().toISOString(),
    ...result,
    // An upload API success is not an independent restore or mirror verification.
    note: "Saved means the upload API reported success. This report does not verify a restored copy or mirror.",
  }, null, 2);
}
