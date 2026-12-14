import { expect, test } from "@playwright/test";
import mongoose from "../../Backend/node_modules/mongoose/index.js";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";

const DEADLINE_KEY = "jamify:track-deadlines";
const DEADLINE_VERSION_PREFIX = "jamify:track-deadlines:version:";
const LOCK_PREFIX = "jamify:track-deadlines:lock:";

let Room;
let redisClient;
let scheduler;
let controllers;
let queueControllers;
let setIo;
let musicProvider;
const createdRoomIds = new Set();
const socketEvents = [];

const playbackIo = {
  to(roomId) {
    return {
      emit(event, payload) {
        socketEvents.push({ roomId: roomId.toString(), event, payload });
      }
    };
  }
};

const track = (id, duration = 60) => ({
  provider: "test",
  providerTrackId: id,
  streamUrl: `https://example.test/${id}.mp3`,
  title: `Track ${id}`,
  artist: "Scheduler Test",
  cover: "",
  duration,
  addedBy: new mongoose.Types.ObjectId(),
  addedAt: new Date()
});

const createRoom = async ({
  currentTrack = track(`current-${randomUUID()}`),
  queue = [],
  isPlaying = true,
  playbackPosition = 0,
  playbackStartedAt = isPlaying ? new Date() : null,
  members = []
} = {}) => {
  const room = await Room.create({
    name: `Scheduler test ${randomUUID()}`,
    currentTrack,
    queue,
    members,
    isPlaying,
    playbackPosition,
    playbackStartedAt
  });
  createdRoomIds.add(room._id.toString());
  return room;
};

const deadlineFor = async (roomId) => {
  const prefix = `${roomId}:`;
  const entries = await redisClient.zRangeWithScores(DEADLINE_KEY, 0, -1);
  const entry = entries.find(({ value }) => value === roomId.toString() || value.startsWith(prefix));
  return entry ? Number(entry.score) : null;
};

const removeDeadlineEntries = async (roomId) => {
  const id = roomId.toString();
  const entries = await redisClient.zRange(DEADLINE_KEY, 0, -1);
  const members = entries.filter((value) => value === id || value.startsWith(`${id}:`));
  await Promise.all([
    redisClient.zRem(DEADLINE_KEY, id, ...members),
    redisClient.del(`${DEADLINE_VERSION_PREFIX}${id}`),
    redisClient.del(`${LOCK_PREFIX}${id}`)
  ]);
};

const invoke = async (handler, { id, body = {}, params = {}, user } = {}) => {
  let statusCode = 200;
  let payload;
  const res = {
    status(code) {
      statusCode = code;
      return this;
    },
    json(value) {
      payload = value;
      return this;
    }
  };

  await handler({ params: { id, roomId: id, ...params }, body, user }, res);
  return { statusCode, payload };
};

const expectScheduledNear = async (roomId, expected, toleranceMs = 1_000) => {
  const actual = await deadlineFor(roomId);
  expect(actual).not.toBeNull();
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(toleranceMs);
};

const startMusicProvider = async () => {
  const port = "5052";
  musicProvider = spawn(process.execPath, ["e2e/music-provider-stub.js"], {
    cwd: new URL("../../Backend/", import.meta.url),
    env: { ...process.env, MUSIC_PROVIDER_PORT: port },
    stdio: "ignore"
  });

  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://localhost:${port}/health`);
      if (response.status === 204) return `http://localhost:${port}`;
    } catch {
      // The stub has not started listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  throw new Error("The scheduler test music-provider stub did not start");
};

test.describe("backend playback scheduler", () => {
  test.describe.configure({ mode: "serial" });

  test.beforeAll(async () => {
    process.env.REDIS_URL = process.env.JAMIFY_E2E_REDIS_URL;
    process.env.MUSIC_PROVIDER_BASE_URL = await startMusicProvider();

    ({ default: Room } = await import("../../Backend/models/Room.js"));
    ({ default: redisClient } = await import("../../Backend/database/redis.js"));
    scheduler = await import("../../Backend/services/playbackSchedulerService.js");
    controllers = await import("../../Backend/controllers/roomsControllers.js");
    queueControllers = await import("../../Backend/controllers/queueControllers.js");
    ({ setIo } = await import("../../Backend/socket/socketManager.js"));

    if (mongoose.connection.readyState === 0) {
      await mongoose.connect(process.env.JAMIFY_E2E_MONGODB_URI);
    }
    if (!redisClient.isOpen) {
      await redisClient.connect();
    }
    setIo(playbackIo);
  });

  test.beforeEach(async () => {
    socketEvents.length = 0;
  });

  test.afterEach(async () => {
    const roomIds = [...createdRoomIds];
    createdRoomIds.clear();
    if (roomIds.length === 0) return;

    await Promise.all(roomIds.map(removeDeadlineEntries));
    await Room.deleteMany({ _id: { $in: roomIds } });
  });

  test.afterAll(async () => {
    musicProvider?.kill();
    if (redisClient?.isOpen) await redisClient.quit();
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
  });

  test("schedules a playing track from its remaining server duration", async () => {
    const now = Date.now();
    const room = await createRoom({
      currentTrack: track("remaining", 100),
      playbackPosition: 20,
      playbackStartedAt: new Date(now - 5_000)
    });

    await scheduler.scheduleTrackEnd(room);

    await expectScheduledNear(room._id, now + 75_000);
  });

  test("does not schedule paused rooms or rooms without a current track", async () => {
    const paused = await createRoom({
      currentTrack: track("paused"),
      isPlaying: false,
      playbackPosition: 12,
      playbackStartedAt: null
    });
    const empty = await createRoom({
      currentTrack: null,
      isPlaying: false,
      playbackStartedAt: null
    });
    await redisClient.zAdd(DEADLINE_KEY, [
      { score: Date.now() + 30_000, value: paused._id.toString() },
      { score: Date.now() + 30_000, value: empty._id.toString() }
    ]);

    await Promise.all([
      scheduler.scheduleTrackEnd(paused),
      scheduler.scheduleTrackEnd(empty)
    ]);

    await expect(deadlineFor(paused._id)).resolves.toBeNull();
    await expect(deadlineFor(empty._id)).resolves.toBeNull();
  });

  test("automatically advances an ended track to the first queued track", async () => {
    const next = track("automatic-next", 90);
    const room = await createRoom({
      currentTrack: track("automatic-current", 10),
      queue: [next],
      playbackPosition: 10,
      playbackStartedAt: new Date(Date.now() - 20_000)
    });
    await scheduler.scheduleTrackEnd(room);

    await scheduler.processDueTracks();

    const stored = await Room.findById(room._id);
    expect(stored.currentTrack.providerTrackId).toBe(next.providerTrackId);
    expect(stored.queue).toHaveLength(0);
    expect(stored.isPlaying).toBe(true);
    expect(stored.playbackPosition).toBe(0);
  });

  test("stops playback when an ended track has no queued successor", async () => {
    const room = await createRoom({
      currentTrack: track("last-track", 10),
      playbackPosition: 10,
      playbackStartedAt: new Date(Date.now() - 20_000)
    });
    await scheduler.scheduleTrackEnd(room);

    await scheduler.processDueTracks();

    const stored = await Room.findById(room._id);
    expect(stored.currentTrack).toBeNull();
    expect(stored.isPlaying).toBe(false);
    expect(stored.playbackPosition).toBe(0);
    expect(stored.playbackStartedAt).toBeNull();
    await expect(deadlineFor(room._id)).resolves.toBeNull();
  });

  test("allows only one of two workers to transition the same due track", async () => {
    const next = track("single-winner-next", 90);
    const room = await createRoom({
      currentTrack: track("single-winner-current", 10),
      queue: [next],
      playbackPosition: 10,
      playbackStartedAt: new Date(Date.now() - 20_000)
    });
    await scheduler.scheduleTrackEnd(room);
    const initialVersion = room.stateVersion;

    await Promise.all([
      scheduler.processDueTracks(),
      scheduler.processDueTracks()
    ]);

    const stored = await Room.findById(room._id);
    expect(stored.currentTrack.providerTrackId).toBe(next.providerTrackId);
    expect(stored.queue).toHaveLength(0);
    expect(stored.stateVersion).toBe(initialVersion + 1);
  });

  test("does not let a stale deadline advance a different current track", async () => {
    const original = track("stale-original", 10);
    const next = track("stale-next", 90);
    const room = await createRoom({
      currentTrack: original,
      queue: [next],
      playbackPosition: 10,
      playbackStartedAt: new Date(Date.now() - 20_000)
    });
    await scheduler.scheduleTrackEnd(room);

    const skip = await invoke(controllers.skipTrack, {
      id: room._id.toString(),
      body: { trackId: original.providerTrackId }
    });
    expect(skip.statusCode).toBe(200);

    await scheduler.processDueTracks();

    const stored = await Room.findById(room._id);
    expect(stored.currentTrack.providerTrackId).toBe(next.providerTrackId);
    expect(stored.isPlaying).toBe(true);
    expect(stored.queue).toHaveLength(0);
  });

  test("rebuilds deadlines for active rooms after a backend restart", async () => {
    const active = await createRoom({
      currentTrack: track("recovery-active", 120),
      playbackPosition: 30,
      playbackStartedAt: new Date(Date.now() - 10_000)
    });
    const paused = await createRoom({
      currentTrack: track("recovery-paused", 120),
      isPlaying: false,
      playbackPosition: 30,
      playbackStartedAt: null
    });
    const beforeRecovery = Date.now();

    await scheduler.recoverTrackDeadlines();

    await expectScheduledNear(active._id, beforeRecovery + 80_000);
    await expect(deadlineFor(paused._id)).resolves.toBeNull();
  });

  test("removes deadlines for invalid or missing durations", async () => {
    const invalid = await createRoom({
      currentTrack: track("invalid-duration", 0),
      playbackStartedAt: new Date()
    });
    const missingId = new mongoose.Types.ObjectId();
    await redisClient.zAdd(DEADLINE_KEY, [
      { score: Date.now() + 10_000, value: invalid._id.toString() },
      { score: Date.now() + 10_000, value: missingId.toString() }
    ]);

    await Promise.all([
      scheduler.scheduleTrackEnd(invalid),
      scheduler.scheduleTrackEnd({
        _id: missingId,
        currentTrack: { ...track("missing-duration"), duration: undefined },
        isPlaying: true,
        playbackPosition: 0,
        playbackStartedAt: new Date()
      })
    ]);

    await expect(deadlineFor(invalid._id)).resolves.toBeNull();
    await expect(deadlineFor(missingId)).resolves.toBeNull();
  });

  test("emits the track-skipped playback snapshot after an automatic advancement", async () => {
    const next = track("socket-next", 90);
    const room = await createRoom({
      currentTrack: track("socket-current", 10),
      queue: [next],
      playbackPosition: 10,
      playbackStartedAt: new Date(Date.now() - 20_000)
    });
    await scheduler.scheduleTrackEnd(room);

    await scheduler.processDueTracks();

    const roomEvents = socketEvents.filter(
      (event) => event.roomId === room._id.toString()
    );
    expect(roomEvents).toHaveLength(1);
    const event = roomEvents[0];
    expect(event.roomId).toBe(room._id.toString());
    expect(event.event).toBe("track-skipped");
    expect(event.payload.currentTrack.providerTrackId).toBe(next.providerTrackId);
    expect(event.payload.queue).toEqual([]);
    expect(event.payload.isPlaying).toBe(true);
    expect(event.payload.syncPosition).toBeGreaterThanOrEqual(0);
  });

  test("removes a malformed stale due entry after releasing its worker lock", async () => {
    const roomId = `invalid-room-id-${randomUUID()}`;
    const lockKey = `${LOCK_PREFIX}${roomId}`;
    await redisClient.zAdd(DEADLINE_KEY, [{ score: Date.now() - 1, value: roomId }]);

    await scheduler.processDueTracks();

    await expect(redisClient.get(lockKey)).resolves.toBeNull();
    await expect(redisClient.zScore(DEADLINE_KEY, roomId)).resolves.toBeNull();
  });

  test("schedules are refreshed after play, pause, seek, and skip mutations", async () => {
    const current = track("mutation-current", 120);
    const queued = track("mutation-queued", 90);
    const room = await createRoom({
      currentTrack: current,
      queue: [queued],
      isPlaying: false,
      playbackPosition: 20,
      playbackStartedAt: null
    });

    await invoke(controllers.startPlayback, { id: room._id.toString() });
    expect(await deadlineFor(room._id)).not.toBeNull();

    await invoke(controllers.pausePlayback, {
      id: room._id.toString(),
      body: { trackId: current.providerTrackId }
    });
    await expect(deadlineFor(room._id)).resolves.toBeNull();

    await invoke(controllers.startPlayback, { id: room._id.toString() });
    await invoke(controllers.seekPlayback, {
      id: room._id.toString(),
      body: { trackId: current.providerTrackId, position: 100 }
    });
    await expectScheduledNear(room._id, Date.now() + 20_000);

    await invoke(controllers.skipTrack, {
      id: room._id.toString(),
      body: { trackId: current.providerTrackId }
    });
    expect(await deadlineFor(room._id)).not.toBeNull();

  });

  test("queue removals preserve the current track deadline", async () => {
    const queued = track("queue-change-existing", 90);
    const room = await createRoom({
      currentTrack: track("queue-change-current", 120),
      queue: [queued],
      playbackPosition: 10,
      playbackStartedAt: new Date()
    });
    await scheduler.scheduleTrackEnd(room);
    const deadlineBeforeRemoval = await deadlineFor(room._id);

    const removal = await invoke(queueControllers.removeSongFromQueue, {
      id: room._id.toString(),
      params: { songId: room.queue[0]._id.toString() },
      user: { id: room.queue[0].addedBy.toString() }
    });
    expect(removal.statusCode).toBe(200);
    expect(await deadlineFor(room._id)).toBe(deadlineBeforeRemoval);
  });

  test("queue insertion that starts playback schedules the new current track", async () => {
    const memberId = new mongoose.Types.ObjectId();
    const room = await createRoom({
      currentTrack: null,
      isPlaying: false,
      playbackStartedAt: null,
      members: [{ user: memberId }]
    });

    const addition = await invoke(queueControllers.addSongToQueue, {
      id: room._id.toString(),
      body: { provider: "jiosaavn", providerTrackId: "e2e-track-1" },
      user: { id: memberId.toString() }
    });
    expect(addition.statusCode).toBe(200);
    expect(addition.payload.currentTrack.providerTrackId).toBe("e2e-track-1");
    expect(await deadlineFor(room._id)).not.toBeNull();
  });

  const runControllerAfterAutomaticCompletion = async (handler, body) => {
    const current = track(`race-current-${randomUUID()}`, 10);
    const next = track(`race-next-${randomUUID()}`, 90);
    const room = await createRoom({
      currentTrack: current,
      queue: [next],
      playbackPosition: 10,
      playbackStartedAt: new Date(Date.now() - 20_000)
    });
    const originalFindById = Room.findById;
    let injectedCompletion = false;

    Room.findById = async function (...args) {
      const staleRoom = await originalFindById.apply(this, args);
      if (!injectedCompletion && args[0].toString() === room._id.toString()) {
        injectedCompletion = true;
        await scheduler.advanceTrackIfDue(room._id);
      }
      return staleRoom;
    };

    try {
      await invoke(handler, { id: room._id.toString(), body: { trackId: current.providerTrackId, ...body } });
    } finally {
      Room.findById = originalFindById;
    }

    return { room, current, next, stored: await Room.findById(room._id) };
  };

  test("completion cannot make a stale pause pause the successor", async () => {
    const { stored, next } = await runControllerAfterAutomaticCompletion(controllers.pausePlayback);
    expect(stored.currentTrack.providerTrackId).toBe(next.providerTrackId);
    expect(stored.isPlaying).toBe(true);
    expect(stored.playbackPosition).toBeLessThan(1);
  });

  test("completion cannot apply a stale seek to the successor", async () => {
    const { stored, next } = await runControllerAfterAutomaticCompletion(controllers.seekPlayback, { position: 5 });
    expect(stored.currentTrack.providerTrackId).toBe(next.providerTrackId);
    expect(stored.playbackPosition).toBeLessThan(1);
  });

  test("completion cannot restart the successor through a stale skip", async () => {
    const { stored, room, next } = await runControllerAfterAutomaticCompletion(controllers.skipTrack);
    expect(stored.currentTrack.providerTrackId).toBe(next.providerTrackId);
    expect(stored.queue).toHaveLength(0);
    expect(stored.stateVersion).toBe(room.stateVersion + 1);
  });

  test("queue removal retries from fresh state instead of requeueing the promoted track", async () => {
    const next = track("race-remove-next", 90);
    const removable = track("race-remove-target", 90);
    const room = await createRoom({
      currentTrack: track("race-remove-current", 10),
      queue: [next, removable],
      playbackPosition: 10,
      playbackStartedAt: new Date(Date.now() - 20_000)
    });
    const originalFindById = Room.findById;
    let injectedCompletion = false;
    Room.findById = async function (...args) {
      const staleRoom = await originalFindById.apply(this, args);
      if (!injectedCompletion && args[0].toString() === room._id.toString()) {
        injectedCompletion = true;
        await scheduler.advanceTrackIfDue(room._id);
      }
      return staleRoom;
    };

    try {
      const removal = await invoke(queueControllers.removeSongFromQueue, {
        id: room._id.toString(),
        params: { songId: room.queue[1]._id.toString() },
        user: { id: room.queue[1].addedBy.toString() }
      });
      expect(removal.statusCode).toBe(200);
    } finally {
      Room.findById = originalFindById;
    }

    const stored = await Room.findById(room._id);
    expect(stored.currentTrack.providerTrackId).toBe(next.providerTrackId);
    expect(stored.queue).toHaveLength(0);
  });

  test("an older unschedule cannot remove a newer track deadline", async () => {
    const room = await createRoom({
      currentTrack: track("deadline-race-current", 10),
      playbackPosition: 10,
      playbackStartedAt: new Date(Date.now() - 20_000)
    });
    const stoppedRoom = await scheduler.advanceTrackIfDue(room._id);
    const restartedRoom = await Room.findOneAndUpdate(
      { _id: room._id, stateVersion: stoppedRoom.stateVersion },
      {
        $set: {
          currentTrack: track("deadline-race-next", 90),
          isPlaying: true,
          playbackPosition: 0,
          playbackStartedAt: new Date()
        },
        $inc: { stateVersion: 1 }
      },
      { new: true }
    );

    await scheduler.scheduleTrackEnd(restartedRoom);
    await scheduler.unscheduleTrackEnd(room._id, stoppedRoom.stateVersion);
    expect(await deadlineFor(room._id)).not.toBeNull();
  });

});
