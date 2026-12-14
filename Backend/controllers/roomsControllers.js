import Room from "../models/Room.js";

import apiresponse from '../utils/api-response.js';
import apierror from '../utils/api-error.js';
import { asynchandler } from '../utils/asynchandler.js';
import { getIo } from "../socket/socketManager.js";
import { createRoomService ,joinRoomService,leaveRoomService} from "../services/roomService.js";
import { getPlaybackPosition, toPlaybackSnapshot } from "../utils/playback.js";
import { getRoomPresentation, presentRoomMembers } from "../services/roomPresentationService.js";
import { cancelRoomGraceDeadline, clearRoomUserPresence } from "../services/roomPresenceService.js";
import { scheduleTrackEnd, unscheduleTrackEnd } from "../services/playbackSchedulerService.js";



export const createRoom = async (req, res) => {

  const { name, genre, vibe } = req.body;

  if (!name) {
    return res.status(400).json({
      error: "Room name is required"
    });
  }

  try {

    console.log("REQ.USER:", req.user);
console.log("REQ.USER.ID:", req.user?.id);
    // ========================================================
    // CREATE ROOM THROUGH SERVICE
    //
    // req.user.id came from authMiddleware.
    // This is the authenticated user's identity.
    // ========================================================

    const room = await createRoomService({
      name,
      genre,
      vibe,
      userId: req.user.id
    });

    console.log("CREATED ROOM:", room);

    return res.status(201).json(room);

  } catch (error) {

    console.error(error);

    return res.status(500).json({
      error: "Failed to create room"
    });

  }
};
export const getRooms = async (req, res) => {

  try {

    const rooms = await Room.find(); //return all rooms from database

    return res.json(rooms);

  } catch (error) {

    console.error(error);

    return res.status(500).json({
      error: "Failed to fetch rooms"
    });

  }

};
export const getRoomById = async (req, res) => {
  try {
    const room = await getRoomPresentation(req.params.id);
    if (!room) return res.status(404).json({ error: "Room not found" });
    return res.json(room);
  } catch (error) {
    console.error(error);
    return res.status(500).json({ error: "Failed to fetch room" });
  }
};
export const startPlayback = async (req, res) => {

  const { id } = req.params;

  const io = getIo();

  try {

    // Fetch room from MongoDB
    const room = await Room.findById(id);

    // Room exists?
    if (!room) {
      return res.status(404).json({
        error: "Room doesn't exist"
      });
    }

    /*
    ==========================================================
    No current song exists.

    This should almost never happen now because
    the first added song automatically starts playing.

    We still keep this check for safety.
    ==========================================================
    */

    if (!room.currentTrack) {
      await unscheduleTrackEnd(id, room.stateVersion);
      return res.status(400).json({
        error: "No current track"
      });
    }

    // A command that was sent for a previous track must never change the
    // current track after a skip. Older clients may omit trackId, so preserve
    // the existing command contract for them.
    if (
      req.body?.trackId &&
      req.body.trackId !== room.currentTrack.providerTrackId
    ) {
      return res.json(toPlaybackSnapshot(room));
    }

    // A play request describes the desired state.  It is safe to retry when
    // the client has not yet received the previous socket/HTTP update.
    if (room.isPlaying) {
      await scheduleTrackEnd(room);
      return res.json(toPlaybackSnapshot(room));
    }

    /*
    ==========================================================
    Resume playback.
    ==========================================================
    */
    room.playbackStartedAt = new Date(); // Set playbackStartedAt to the current timestamp
    room.isPlaying = true;

    // Persist changes in MongoDB
    await room.save();
    await scheduleTrackEnd(room);

    io.to(id).emit("playback-started", toPlaybackSnapshot(room));

    return res.json(toPlaybackSnapshot(room));

  } catch (error) {

    console.error(error);

    return res.status(500).json({
      error: "Failed to start playback"
    });

  }

};
export const pausePlayback = async (req, res) => {

  const { id } = req.params;

  const io = getIo();

  try {

    const room = await Room.findById(id);

    if (!room) {
      return res.status(404).json({
        error: "Room doesn't exist"
      });
    }

    /*
    ==========================================================
    Can't pause if nothing is playing.
    ==========================================================
    */

    if (!room.currentTrack) {
      await unscheduleTrackEnd(id, room.stateVersion);
      return res.status(400).json({
        error: "Nothing is playing"
      });
    }

    if (
      req.body?.trackId &&
      req.body.trackId !== room.currentTrack.providerTrackId
    ) {
      await scheduleTrackEnd(room);
      return res.json(toPlaybackSnapshot(room));
    }

    // A pause request describes the desired state.  Returning the current
    // room makes duplicate clicks and delayed requests harmless.
    if (!room.isPlaying) {
  await unscheduleTrackEnd(id, room.stateVersion);
  return res.json(toPlaybackSnapshot(room));
}

    // The server timeline is authoritative. Do not persist a potentially
    // buffered/stale browser currentTime as the room position.
    const estimatedPosition = getPlaybackPosition(room);
    const trackDuration = Number(room.currentTrack.duration);
    const playbackPosition =
      Number.isFinite(trackDuration) && trackDuration > 0
        ? Math.min(estimatedPosition, trackDuration)
        : estimatedPosition;

    // Purane read ke basis par save nahi karte; version mismatch hua toh latest snapshot bhejte hain.
    const updatedRoom = await Room.findOneAndUpdate(
      {
        _id: id,
        stateVersion: room.stateVersion,
        isPlaying: true,
        "currentTrack.providerTrackId": room.currentTrack.providerTrackId,
        playbackStartedAt: room.playbackStartedAt,
      },
      {
        $set: { playbackPosition, playbackStartedAt: null, isPlaying: false },
        $inc: { stateVersion: 1 },
      },
      { new: true, runValidators: true }
    );

    if (!updatedRoom) {
      const latestRoom = await Room.findById(id);
      if (!latestRoom) return res.status(404).json({ error: "Room doesn't exist" });
      await scheduleTrackEnd(latestRoom);
      return res.json(toPlaybackSnapshot(latestRoom));
    }
    await unscheduleTrackEnd(id, updatedRoom.stateVersion);

    io.to(id).emit("playback-paused", toPlaybackSnapshot(updatedRoom));

    return res.json(toPlaybackSnapshot(updatedRoom));

  } catch (error) {

    console.error(error);

    return res.status(500).json({
      error: "Failed to pause playback"
    });

  }

};
export const skipTrack = async (req, res) => {

  const { id } = req.params;

  const io = getIo();

  try {

    const room = await Room.findById(id);

    if (!room) {
      return res.status(404).json({
        error: "Room doesn't exist"
      });
    }

    /*
    ==========================================================
    Nothing is currently playing.
    ==========================================================
    */

    if (!room.currentTrack) {

      await unscheduleTrackEnd(id, room.stateVersion);

      return res.status(400).json({
        error: "Nothing to skip"
      });

    }

    // An ended event or retry for an older track is an idempotent no-op.
    if (
      req.body?.trackId &&
      req.body.trackId !== room.currentTrack.providerTrackId
    ) {
      await scheduleTrackEnd(room);
      return res.json(toPlaybackSnapshot(room));
    }

    /*
    ==========================================================
    Queue empty.

    Playback finishes.
    ==========================================================
    */

    if (room.queue.length === 0) {

      const updatedRoom = await Room.findOneAndUpdate(
        { _id: id, stateVersion: room.stateVersion, "currentTrack.providerTrackId": room.currentTrack.providerTrackId, playbackStartedAt: room.playbackStartedAt },
        { $set: { currentTrack: null, isPlaying: false, playbackPosition: 0, playbackStartedAt: null }, $inc: { stateVersion: 1 } },
        { new: true, runValidators: true }
      );
      if (!updatedRoom) {
        const latestRoom = await Room.findById(id);
        if (!latestRoom) return res.status(404).json({ error: "Room doesn't exist" });
        await scheduleTrackEnd(latestRoom);
        return res.json(toPlaybackSnapshot(latestRoom));
      }
      await unscheduleTrackEnd(id, updatedRoom.stateVersion);
      io.to(id).emit("track-skipped", toPlaybackSnapshot(updatedRoom));
      return res.json(toPlaybackSnapshot(updatedRoom));

    }

    /*
    ==========================================================
    Move first queued song into currentTrack.

    Queue ONLY stores upcoming songs.
    ==========================================================
    */

    const nextTrack = room.queue[0];
    const updatedRoom = await Room.findOneAndUpdate(
      { _id: id, stateVersion: room.stateVersion, "currentTrack.providerTrackId": room.currentTrack.providerTrackId, playbackStartedAt: room.playbackStartedAt },
      { $set: { currentTrack: nextTrack, queue: room.queue.slice(1), isPlaying: true, playbackPosition: 0, playbackStartedAt: new Date() }, $inc: { stateVersion: 1 } },
      { new: true, runValidators: true }
    );
    if (!updatedRoom) {
      const latestRoom = await Room.findById(id);
      if (!latestRoom) return res.status(404).json({ error: "Room doesn't exist" });
      await scheduleTrackEnd(latestRoom);
      return res.json(toPlaybackSnapshot(latestRoom));
    }
    await scheduleTrackEnd(updatedRoom);
    io.to(id).emit("track-skipped", toPlaybackSnapshot(updatedRoom));
    return res.json(toPlaybackSnapshot(updatedRoom));

  } catch (error) {

    console.error(error);

    return res.status(500).json({
      error: "Failed to skip track"
    });

  }

};

// Seeking is a host command, just like play/pause/skip. It updates the server
// timeline first and then broadcasts the resulting snapshot to every member.
export const seekPlayback = async (req, res) => {
  const { id } = req.params;
  const io = getIo();

  try {
    const room = await Room.findById(id);

    if (!room) {
      return res.status(404).json({ error: "Room doesn't exist" });
    }

    if (!room.currentTrack) {
      await unscheduleTrackEnd(id, room.stateVersion);
      return res.status(400).json({ error: "Nothing is playing" });
    }

    if (
      req.body?.trackId &&
      req.body.trackId !== room.currentTrack.providerTrackId
    ) {
      await scheduleTrackEnd(room);
      return res.json(toPlaybackSnapshot(room));
    }

    const requestedPosition = Number(req.body?.position);
    if (!Number.isFinite(requestedPosition) || requestedPosition < 0) {
      return res.status(400).json({ error: "A valid playback position is required" });
    }

    const duration = Number(room.currentTrack.duration);
    const playbackPosition =
      Number.isFinite(duration) && duration > 0
        ? Math.min(requestedPosition, duration)
        : requestedPosition;
    const updatedRoom = await Room.findOneAndUpdate(
      { _id: id, stateVersion: room.stateVersion, "currentTrack.providerTrackId": room.currentTrack.providerTrackId, playbackStartedAt: room.playbackStartedAt, isPlaying: room.isPlaying },
      { $set: { playbackPosition, playbackStartedAt: room.isPlaying ? new Date() : null }, $inc: { stateVersion: 1 } },
      { new: true, runValidators: true }
    );
    if (!updatedRoom) {
      const latestRoom = await Room.findById(id);
      if (!latestRoom) return res.status(404).json({ error: "Room doesn't exist" });
      await scheduleTrackEnd(latestRoom);
      return res.json(toPlaybackSnapshot(latestRoom));
    }
    if (updatedRoom.isPlaying) {
      await scheduleTrackEnd(updatedRoom);
    } else {
      await unscheduleTrackEnd(id, updatedRoom.stateVersion);
    }

    const snapshot = toPlaybackSnapshot(updatedRoom);
    io.to(id).emit("playback-seeked", snapshot);
    return res.json(snapshot);
  } catch (error) {
    console.error(error);
    return res.status(500).json({ error: "Failed to seek playback" });
  }
};
export const joinRoom = async (req, res) => {

  const { roomId } = req.params;

  try {

    await cancelRoomGraceDeadline(roomId, req.user.id);
    const room = await joinRoomService(roomId, req.user.id);

    return res.status(200).json(await getRoomPresentation(roomId));

  } catch (error) {

    console.error(error);

    return res.status(error.statusCode || 500).json({
      error: error.message || "Failed to join room"
    });
  }
};
export const leaveRoom = async (req, res) => {
  const { roomId } = req.params;
  const io = getIo();

  try {
    const previousRoom = await Room.findById(roomId)
      .select("host members")
      .populate("members.user", "username")
      .lean();
    const previousHostId = previousRoom?.host?.toString();
    const updatedRoom = await leaveRoomService(roomId, req.user.id);

    // Explicit Leave applies to all open tabs for this account in this room.
    const roomSockets = await io.in(roomId).fetchSockets();
    await Promise.all(roomSockets
      .filter((socket) => socket.data.userId?.toString() === req.user.id.toString())
      .map(async (socket) => {
        socket.leave(roomId);
        socket.data.joinedRoomIds?.delete(roomId.toString());
      }));
    await clearRoomUserPresence(roomId, req.user.id.toString());

    if (!updatedRoom) {
      io.to(roomId).emit("room-closed", { roomId, reason: "empty" });
      return res.status(200).json({ room: null, closed: true });
    }

    const members = presentRoomMembers(updatedRoom);

    const payload = {
      roomId,
      host: updatedRoom.host,
      members,
      users: members,
      stateVersion: updatedRoom.stateVersion,
      updatedAt: updatedRoom.updatedAt,
    };

    io.to(roomId).emit("members-updated", payload);
    const departedMember = previousRoom?.members.find(
      (member) => member.user?._id?.toString() === req.user.id.toString()
    );
    io.to(roomId).emit("user-left", {
      userId: req.user.id,
      name: departedMember?.user?.username || "A listener",
    });
    if (previousHostId !== updatedRoom.host?.toString()) {
      io.to(roomId).emit("host-changed", {
        previousHostId,
        host: updatedRoom.host,
        members,
        stateVersion: updatedRoom.stateVersion,
      });
    }

    return res.status(200).json({ room: updatedRoom, ...payload });
  } catch (error) {
    console.error(error);
    return res.status(error.statusCode || 500).json({
      error: error.message || "Failed to leave room",
    });
  }
};
