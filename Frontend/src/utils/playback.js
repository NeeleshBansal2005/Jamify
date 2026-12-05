export const getPlaybackPosition = (room) => {
  if (!room) return 0;

  // Server snapshot se mili position ko base position banao.
  const snapshotPosition = Number(
    room.syncPosition ?? room.playbackPosition ?? 0
  );

  const basePosition =
    Number.isFinite(snapshotPosition) && snapshotPosition >= 0
      ? snapshotPosition
      : 0;

  // Paused room mein position constant rehni chahiye.
  if (!room.isPlaying) {
    return basePosition;
  }

  // Naye snapshots ke liye local monotonic clock use karo.
  if (Number.isFinite(room.syncReceivedAt)) {
    const elapsedSeconds = Math.max(
      0,
      performance.now() - room.syncReceivedAt
    ) / 1000;

    return basePosition + elapsedSeconds;
  }

  // Backward compatibility: purane snapshots ka fallback.
  if (!room.playbackStartedAt) {
    return basePosition;
  }

  const startedAt = new Date(room.playbackStartedAt).getTime();

  if (!Number.isFinite(startedAt)) {
    return basePosition;
  }

  const elapsedSeconds = Math.max(
    0,
    Date.now() - startedAt
  ) / 1000;

  return Math.max(
    0,
    Number(room.playbackPosition) || 0
  ) + elapsedSeconds;
};