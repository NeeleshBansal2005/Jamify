// Playback position hamesha seconds mein store/calculate hoti hai.
export const getPlaybackPosition = (room, now = Date.now()) => {
  const storedPosition = Number(room?.playbackPosition ?? 0);
  const basePosition =
    Number.isFinite(storedPosition) && storedPosition >= 0
      ? storedPosition
      : 0;

  if (!room?.isPlaying || !room?.playbackStartedAt) {
    return basePosition;
  }

  const startedAt = new Date(room.playbackStartedAt).getTime();

  if (!Number.isFinite(startedAt)) {
    return basePosition;
  }

  // Negative elapsed time se position ko peeche nahi jaane dena.
  const elapsedSeconds = Math.max(0, now - startedAt) / 1000;

  return basePosition + elapsedSeconds;
};

// REST aur Socket.IO dono par ek hi snapshot format bhejenge.
export const toPlaybackSnapshot = (room) => {
  if (!room) return room;

  // Mongoose document aur lean/plain object, dono support karo.
  const snapshot =
    typeof room.toObject === "function" ? room.toObject() : { ...room };

  return {
    ...snapshot,
    // Client is position ko receive karne ke baad elapsed time add karega.
    syncPosition: getPlaybackPosition(snapshot),
  };
};