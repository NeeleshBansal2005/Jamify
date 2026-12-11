import mongoose from "mongoose";
import Room from "../models/Room.js";
import { getIo } from "../socket/socketManager.js";
import { getSongById } from "../services/musicService.js";
import { toPlaybackSnapshot } from "../utils/playback.js";


// ==========================================================
// ADD SONG TO QUEUE
// Any current room member may add a song.
// Duplicate detection and insertion happen in one atomic
// MongoDB document update, so concurrent requests cannot race.
// ==========================================================

export const addSongToQueue = async (req, res) => {
  const { roomId } = req.params;
  const { provider, providerTrackId } = req.body;

  if (!provider || !providerTrackId) {
    return res.status(400).json({
      error: "Missing provider or providerTrackId",
    });
  }

  if (provider !== "jiosaavn") {
    return res.status(400).json({
      error: "Unsupported music provider",
    });
  }

  if (!mongoose.isValidObjectId(roomId) || !mongoose.isValidObjectId(req.user?.id)) {
    return res.status(400).json({
      error: "Invalid room or user",
    });
  }

  try {
    const userId = new mongoose.Types.ObjectId(req.user.id);

    // Check membership before calling the external music service. The
    // membership condition is repeated in the atomic write below because
    // a user could leave the room while song metadata is being fetched.
    const roomExists = await Room.exists({ _id: roomId });
    if (!roomExists) {
      return res.status(404).json({ error: "Room not found" });
    }

    const isMember = await Room.exists({
      _id: roomId,
      "members.user": userId,
    });

    if (!isMember) {
      return res.status(403).json({
        error: "You must be a member of the room to add songs",
      });
    }

    // Always store canonical metadata from the music provider, never
    // client-supplied titles, artwork, or stream URLs.
    const song = await getSongById(providerTrackId);

    if (!song) {
      return res.status(404).json({ error: "Song not found" });
    }

    if (
      song.provider !== provider ||
      String(song.providerTrackId) !== String(providerTrackId) ||
      !song.streamUrl ||
      !song.title ||
      !song.artist ||
      !Number.isFinite(Number(song.duration)) ||
      Number(song.duration) <= 0
    ) {
      return res.status(400).json({ error: "Invalid track data" });
    }

    const now = new Date();

    // Pipeline updates bypass Mongoose's document save hooks/defaults,
    // so create the subdocument identity and timestamps explicitly.
    const track = {
      _id: new mongoose.Types.ObjectId(),
      provider: song.provider,
      providerTrackId: String(song.providerTrackId),
      streamUrl: song.streamUrl,
      title: song.title,
      artist: song.artist,
      cover: song.cover || "",
      duration: Number(song.duration),
      addedBy: userId,
      addedAt: now,
    };

    // MongoDB evaluates this filter and applies the pipeline atomically
    // against the latest version of this room document. If another request
    // inserts the same track first, this filter no longer matches.
    const noDuplicateTrack = {
      $nor: [
        {
          "currentTrack.provider": track.provider,
          "currentTrack.providerTrackId": track.providerTrackId,
        },
        {
          queue: {
            $elemMatch: {
              provider: track.provider,
              providerTrackId: track.providerTrackId,
            },
          },
        },
      ],
    };

    const currentTrackIsEmpty = {
      $eq: [{ $ifNull: ["$currentTrack", null] }, null],
    };

    const updatedRoom = await Room.findOneAndUpdate(
      {
        _id: roomId,
        "members.user": userId,
        ...noDuplicateTrack,
      },
      [
        {
          $set: {
            // The first song starts immediately; later songs are appended.
            currentTrack: {
              $cond: [currentTrackIsEmpty, { $literal: track }, "$currentTrack"],
            },
            queue: {
              $cond: [
                currentTrackIsEmpty,
                { $ifNull: ["$queue", []] },
                {
                  $concatArrays: [
                    { $ifNull: ["$queue", []] },
                    [{ $literal: track }],
                  ],
                },
              ],
            },
            playbackPosition: {
              $cond: [currentTrackIsEmpty, 0, { $ifNull: ["$playbackPosition", 0] }],
            },
            playbackStartedAt: {
              $cond: [currentTrackIsEmpty, now, "$playbackStartedAt"],
            },
            isPlaying: {
              $cond: [currentTrackIsEmpty, true, "$isPlaying"],
            },
            // findOneAndUpdate does not run the schema's pre-save hook.
            stateVersion: {
              $add: [{ $ifNull: ["$stateVersion", 0] }, 1],
            },
            updatedAt: now,
          },
        },
      ],
      {
        new: true,
        timestamps: false,
      }
    );

    if (!updatedRoom) {
      // Determine why the atomic condition did not match. This read is
      // only for the response; it does not participate in duplicate safety.
      const latestRoom = await Room.findById(roomId).select("_id members currentTrack queue");
      if (!latestRoom) {
        return res.status(404).json({ error: "Room not found" });
      }

      const stillMember = latestRoom.members.some(
        (member) => member.user?.toString() === userId.toString()
      );

      if (!stillMember) {
        return res.status(403).json({
          error: "You must be a member of the room to add songs",
        });
      }

      return res.status(409).json({
        error: "Song is already in this room",
      });
    }

    const snapshot = toPlaybackSnapshot(updatedRoom);
    getIo().to(roomId).emit("song-added", snapshot);

    return res.status(200).json(snapshot);
  } catch (error) {
    console.error("Failed to add song to queue:", error);
    return res.status(500).json({
      error: "Failed to add song",
    });
  }
};


// ==========================================================
// REMOVE SONG FROM QUEUE
// The host can remove any queued song; contributors can remove their own.
// ==========================================================

export const removeSongFromQueue = async (req, res) => {

  const { roomId, songId } = req.params;

  try {

    // Find room from MongoDB.
    const room = await Room.findById(roomId);

    if (!room) {
      return res.status(404).json({
        error: "Room not found"
      });
    }

    // Only the authenticated host can remove song or the person that added the song can remove it

    const songIndex = room.queue.findIndex(
      (song) => song._id.toString() === songId
    ); // Find the index of the song in the queue by matching the song's _id with the provided songId from the request parameters. This is necessary because we need to know which song to remove from the queue.
    if (songIndex === -1) {
      return res.status(404).json({
        error: "Song not found in queue"
      });
    }

    // A missing song is handled above, before evaluating its owner.
    const isHost = room.host?.toString() === req.user.id.toString();
    const isSongOwner =
      room.queue[songIndex].addedBy?.toString() === req.user.id.toString();

    if (!isHost && !isSongOwner) {
      return res.status(403).json({
        error: "Only the host or the person who added the song can remove it"
      });
    }

    // Queue entries are Mongoose subdocuments. Use their unique _id rather
    // than providerTrackId so removing one copy of a song cannot remove every
    // duplicate in the queue.
  
    // CurrentTrack is separate from queue, so this only
    // removes an upcoming song.
    room.queue.splice(songIndex, 1);

    await room.save();
    // Notify everyone in the room about the updated queue.
    const io = getIo();
   const snapshot = toPlaybackSnapshot(room);

io.to(roomId).emit("song-removed", snapshot);

return res.status(200).json(snapshot);

  } catch (error) {

    console.error(error);


    return res.status(500).json({
      error: "Failed to remove song"
    });
  }
};
