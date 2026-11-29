export type PlaybackStats = {
  progressReportsSucceeded: number;
  progressReportsFailed: number;
  streamChunksFailed: number;
};

export type WatchStopReason =
  | "target_reached"
  | "episode_limit"
  | "no_next_episode"
  | "media_end"
  | "interrupted"
  | "unknown";

export type WatchAssessment = {
  status: "met" | "insufficient" | "unconfirmed";
  targetSeconds: number;
  observedSeconds: number;
  shortfallSeconds: number;
  streamedBytes: number | null;
  realWatchRequired: boolean;
  stopReason: WatchStopReason;
  stats: PlaybackStats;
  serverConfirmed: false;
  reasons: string[];
};

export type WatchEvidenceInput = {
  targetSeconds: number;
  observedSeconds: number;
  streamedBytes: number | null;
  realWatchRequired: boolean;
  stopReason: WatchStopReason;
  stats: PlaybackStats;
  /** At least one selected segment had no usable media stream. */
  streamUnavailable?: boolean;
};

function nonNegativeFinite(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

export function emptyPlaybackStats(): PlaybackStats {
  return { progressReportsSucceeded: 0, progressReportsFailed: 0, streamChunksFailed: 0 };
}

/** Add counters without sharing mutable per-episode objects with the summary. */
export function sumPlaybackStats(values: ReadonlyArray<PlaybackStats | undefined>): PlaybackStats {
  return values.reduce<PlaybackStats>((total, value) => ({
    progressReportsSucceeded: total.progressReportsSucceeded + Math.floor(nonNegativeFinite(value?.progressReportsSucceeded ?? 0)),
    progressReportsFailed: total.progressReportsFailed + Math.floor(nonNegativeFinite(value?.progressReportsFailed ?? 0)),
    streamChunksFailed: total.streamChunksFailed + Math.floor(nonNegativeFinite(value?.streamChunksFailed ?? 0)),
  }), emptyPlaybackStats());
}

/**
 * Only local evidence is assessed: "met" does not mean server-side retention was
 * confirmed. Missing duration/zero required media bytes is insufficient; incomplete
 * stream or heartbeat evidence is unconfirmed. Neither outcome initiates playback.
 * A short segment with no scheduled heartbeat is not itself a failed heartbeat.
 */
export function assessWatchEvidence(input: WatchEvidenceInput): WatchAssessment {
  const targetSeconds = nonNegativeFinite(input.targetSeconds);
  const observedSeconds = nonNegativeFinite(input.observedSeconds);
  const streamedBytes = input.realWatchRequired
    ? input.streamedBytes == null ? null : nonNegativeFinite(input.streamedBytes)
    : null;
  const stats = sumPlaybackStats([input.stats]);
  const shortfallSeconds = Math.max(0, targetSeconds - observedSeconds);
  const reasons: string[] = [];

  if (targetSeconds === 0) reasons.push("A valid positive playback target was not available");
  if (shortfallSeconds > 0) reasons.push(`Observed ${observedSeconds}s of ${targetSeconds}s; ${shortfallSeconds}s short`);
  if (input.stopReason === "episode_limit") reasons.push("Sequence Play reached the episode limit");
  if (input.stopReason === "no_next_episode") reasons.push("No next episode was available");
  if (input.stopReason === "media_end" && shortfallSeconds > 0) reasons.push("The selected media ended before the target");
  if (input.stopReason === "interrupted") reasons.push("Playback was interrupted");
  if (input.realWatchRequired && streamedBytes === 0) reasons.push("Real Watch produced no media bytes");
  if (input.realWatchRequired && streamedBytes === null) reasons.push("Real Watch media byte evidence was unavailable");
  if (input.realWatchRequired && input.streamUnavailable) reasons.push("At least one playback segment had no usable media stream");
  if (stats.streamChunksFailed > 0) reasons.push(`${stats.streamChunksFailed} media stream chunk(s) failed`);
  if (stats.progressReportsFailed > 0) reasons.push(`${stats.progressReportsFailed} progress report(s) failed`);
  if (stats.progressReportsFailed > 0 && stats.progressReportsSucceeded === 0) reasons.push("No attempted progress report was accepted");

  let status: WatchAssessment["status"] = "met";
  if (shortfallSeconds > 0 || (input.realWatchRequired && streamedBytes === 0)) {
    status = "insufficient";
  } else if (
    targetSeconds === 0 ||
    input.stopReason === "interrupted" ||
    input.stopReason === "unknown" ||
    stats.streamChunksFailed > 0 ||
    stats.progressReportsFailed > 0 ||
    (input.realWatchRequired && (streamedBytes === null || input.streamUnavailable))
  ) {
    status = "unconfirmed";
  }
  if (status === "met") reasons.push("Local playback evidence reached the target; server-side retention was not confirmed");

  return {
    status, targetSeconds, observedSeconds, shortfallSeconds, streamedBytes,
    realWatchRequired: input.realWatchRequired, stopReason: input.stopReason,
    stats, serverConfirmed: false, reasons,
  };
}
