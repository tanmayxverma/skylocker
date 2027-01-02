/** Server-provided minimum wait, not a guarantee that all server gates allow
 * another upload. No timers or automatic retries are scheduled. */
export interface UploadRetryHint {
  retryAfterSeconds: number;
  notBefore: number;
}

const MAX_DATE_MS = 8_640_000_000_000_000;
function fromSeconds(value: unknown, now: number): UploadRetryHint | undefined {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 ||
      !Number.isFinite(now) || now + value * 1000 > MAX_DATE_MS) return undefined;
  return { retryAfterSeconds: value, notBefore: now + value * 1000 };
}

/** RFC 9110 uses nonnegative delay-seconds or an HTTP-date. Prefer the header;
 * a matching server JSON field is a fallback if the proxy omitted it. */
export function parseRetryAfter(
  header: string | null,
  fallback?: unknown,
  now = Date.now(),
): UploadRetryHint | undefined {
  if (header) {
    const raw = header.trim();
    if (/^\d+$/.test(raw)) {
      const hint = fromSeconds(Number(raw), now);
      if (hint) return hint;
    } else {
      // Accept the standard preferred HTTP-date format, not arbitrary
      // locale-dependent strings or numeric coercions.
      if (/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(raw)) {
        const at = Date.parse(raw);
        if (Number.isFinite(at)) {
          const hint = fromSeconds(Math.max(0, Math.ceil((at - now)/1000)), now);
          if (hint) return hint;
        }
      }
    }
  }
  return fromSeconds(fallback, now);
}

export function formatRetryAdvice(hint: UploadRetryHint): string {
  let seconds = hint.retryAfterSeconds;
  const parts: string[] = [];
  for (const [unit, amount] of [["d",86400],["h",3600],["m",60],["s",1]] as const) {
    const count = Math.floor(seconds / amount);
    if (count) { parts.push(`${count}${unit}`); seconds -= count * amount; }
  }
  const duration = parts.join(" ") || "0s";
  return `Server requested a wait of at least ${duration} at the time of rejection (not before ${new Date(hint.notBefore).toLocaleString()}). Other limits may still apply.`;
}
