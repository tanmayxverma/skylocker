/**
 * Distinct upload progress stage labels and bounded polling state for #22.
 * Never re-sends a file whose final save outcome is uncertain.
 */

export const DEFAULT_UPLOAD_STALL_TIMEOUT_MS = 5 * 60 * 1000;

export class UploadOutcomeUnknownError extends Error {
  constructor(
    message: string,
    public readonly uploadId: string,
    public readonly lastStage: string,
    public readonly cooldownUntilMs: number | null = null,
  ) {
    super(message);
    this.name = "UploadOutcomeUnknownError";
  }
}

export interface UploadStageFormatInput {
  stage: string;
  serverUploadPct: number;
  tgUploadPct: number;
  uploadedBytes: number;
  speedEtaSuffix?: string;
  cooldownUntilMs?: number | null;
  nowMs?: number;
}

export function formatRemainingSeconds(seconds: number): string {
  const s = Math.max(0, Math.ceil(seconds));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return rem === 0 ? `${m}m` : `${m}m ${rem}s`;
}

export function formatUploadStageLabel(input: UploadStageFormatInput): string {
  const now = input.nowMs ?? Date.now();
  switch (input.stage) {
    case "uploading":
      return input.uploadedBytes === 0
        ? "Preparing upload..."
        : `Uploading ${input.serverUploadPct}%${input.speedEtaSuffix ?? ""}`;
    case "flushing_part":
      return "Flushing slice to storage...";
    case "queued":
      return "Waiting in upload queue...";
    case "hashing":
      return "Checking integrity...";
    case "waiting_bot": {
      if (input.cooldownUntilMs && input.cooldownUntilMs > now) {
        const rem = formatRemainingSeconds((input.cooldownUntilMs - now) / 1000);
        return `Waiting for bot cooldown (${rem} left)...`;
      }
      return "Waiting for available bot...";
    }
    case "encrypting":
      return "Encrypting file...";
    case "uploading_main":
      if (input.cooldownUntilMs && input.cooldownUntilMs > now) {
        const rem = formatRemainingSeconds((input.cooldownUntilMs - now) / 1000);
        return `Waiting for rate limit (${rem} left)...`;
      }
      return input.tgUploadPct === 0
        ? "Saving to database..."
        : `Saving to database ${input.tgUploadPct}%`;
    case "copying_backup":
      if (input.cooldownUntilMs && input.cooldownUntilMs > now) {
        const rem = formatRemainingSeconds((input.cooldownUntilMs - now) / 1000);
        return `Backup paused for rate limit (${rem} left)...`;
      }
      return "Saving backup copy...";
    case "saved":
      return "Saved.";
    case "failed":
      return "Upload failed.";
    default:
      return "Checking status...";
  }
}

export interface PollProgressSnapshot {
  stage: string;
  tgUploadedBytes: number;
  cooldownUntilMs?: number | null;
  stageUpdatedAt?: number | null;
  queued?: boolean;
}

export interface PollTrackerState {
  lastStage: string;
  lastTgBytes: number;
  lastCooldownUntilMs: number | null;
  lastProgressAt: number;
}

export function createPollTracker(initial: PollProgressSnapshot, nowMs = Date.now()): PollTrackerState {
  return {
    lastStage: initial.stage,
    lastTgBytes: initial.tgUploadedBytes,
    lastCooldownUntilMs: initial.cooldownUntilMs ?? null,
    lastProgressAt: nowMs,
  };
}

/**
 * Advance poll tracker with the latest status snapshot.
 * Resets the stall clock whenever stage, bytes, or cooldown deadline changes.
 * Returns { stalled: true } only when there has been no progress for at least
 * stallTimeoutMs AND any server-directed cooldown deadline has passed.
 */
export function evaluateUploadPollProgress(
  state: PollTrackerState,
  snapshot: PollProgressSnapshot,
  nowMs = Date.now(),
  stallTimeoutMs = DEFAULT_UPLOAD_STALL_TIMEOUT_MS,
): { nextState: PollTrackerState; stalled: boolean; waitingOnCooldown: boolean } {
  const nextCooldown = snapshot.cooldownUntilMs ?? null;
  const progressed =
    snapshot.stage !== state.lastStage ||
    snapshot.tgUploadedBytes > state.lastTgBytes ||
    (nextCooldown !== null && nextCooldown !== state.lastCooldownUntilMs);

  const nextState: PollTrackerState = progressed
    ? {
        lastStage: snapshot.stage,
        lastTgBytes: Math.max(state.lastTgBytes, snapshot.tgUploadedBytes),
        lastCooldownUntilMs: nextCooldown,
        lastProgressAt: nowMs,
      }
    : state;

  const waitingOnCooldown = nextCooldown !== null && nextCooldown > nowMs;
  const waitingInQueue = snapshot.queued === true || snapshot.stage === "queued";
  const stalled =
    !waitingOnCooldown &&
    !waitingInQueue &&
    nowMs - nextState.lastProgressAt >= stallTimeoutMs;
  return { nextState, stalled, waitingOnCooldown };
}
