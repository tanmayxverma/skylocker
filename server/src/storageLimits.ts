interface LimitOptions {
  min: number;
  max?: number;
  integer?: boolean;
}

/** Validate numeric operator settings at startup with a useful diagnostic. */
export function readStorageLimit(name: string, fallback: number, options: LimitOptions): number {
  const raw = process.env[name]?.trim();
  const value = raw ? Number(raw) : fallback;
  const max = options.max ?? Number.MAX_SAFE_INTEGER;
  if (!Number.isFinite(value) || value < options.min || value > max ||
      (options.integer && !Number.isSafeInteger(value))) {
    throw new Error(`${name} must be a finite ${options.integer ? "integer" : "number"} between ${options.min} and ${max}.`);
  }
  return value;
}

export const GiB = 1024 ** 3;
export const MiB = 1024 ** 2;
// Keep calculations involving two temporary copies within exact integer range.
export const MAX_SAFE_FILE_GIB = Math.floor(Number.MAX_SAFE_INTEGER / (2 * GiB));

export function readStorageBytes(name: string, fallback: number, unit: number, allowZero = false): number {
  const min = allowZero ? 0 : 1 / unit;
  const bytes = Math.floor(readStorageLimit(name, fallback, {
    min, max: Math.floor(Number.MAX_SAFE_INTEGER / unit),
  }) * unit);
  if (!Number.isSafeInteger(bytes) || bytes < (allowZero ? 0 : 1)) {
    throw new Error(`${name} is outside the supported byte range.`);
  }
  return bytes;
}
