import Room from "../models/Room.js";
import { getIo } from "../socket/socketManager.js";
import { getSongById } from "../services/musicService.js";
import { toPlaybackSnapshot } from "../utils/playback.js";
import { scheduleTrackEnd } from "../services/playbackSchedulerService.js";


// ==========================================================
// ADD SONG TO QUEUE
// Any current room member may add a song.
// The backend fetches canonical song data from JioSaavn.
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

  try {
    const userId = req.user?.id?.toString();

    if (!userId) {
      return res.status(401).json({
        error: "Authentication required",
      });
    }

    // Fetch canonical track data instead of trusting client metadata.
    const song = await getSongById(providerTrackId);

    if (!song) {
      return res.status(404).json({
        error: "Song not found",
      });
    }

    if (
      !song.provider ||
      !song.providerTrackId ||
      !song.streamUrl ||
      !song.title ||
      !song.artist ||
      !song.duration
    ) {
      return res.status(400).json({
        error: "Invalid track data",
      });
    }

    const track = {
      ...song,
      addedBy: userId,
    };

    // Common filter: room must exist, user must be a member,
    // and the requested song must not already exist.
    const atomicFilter = {
      _id: roomId,
      "members.user": userId,

      $nor: [
        {
          "currentTrack.provider": track.provider,
          "currentTrack.providerTrackId": track.providerTrackId,  //first condition checks if the current track in the room matches the provider and providerTrackId of the track being added. If it does, it means the song is already playing, and we don't want to add it again.
        },
        {
          queue: {
            $elemMatch: {
              provider: track.provider,
              providerTrackId: track.providerTrackId, //second condition checks if the track being added already exists in the queue. It uses $elemMatch to look for any element in the queue array that matches the provider and providerTrackId of the track being added. If such an element exists, it means the song is already in the queue, and we don't want to add it again.
            },
          },
        },
      ],
    };

    // CASE 1: No song is currently playing.
    // Make the requested song the current track.
    let updatedRoom = await Room.findOneAndUpdate(
      {
        ...atomicFilter, //...atomicFilter means that we are spreading the properties of the atomicFilter object into the new object being created. This is a common pattern in JavaScript to create a new object that combines properties from multiple sources.
        currentTrack: null,
      },
      {
        $set: {
          currentTrack: track,
          playbackPosition: 0,
          playbackStartedAt: new Date(),
          isPlaying: true,
        },
        $inc: { stateVersion: 1 },
      },
      { new: true }
    );

    // CASE 2: A song is already playing.
    // Add the requested song to the upcoming queue.
    if (!updatedRoom) {
      updatedRoom = await Room.findOneAndUpdate(
        {
          ...atomicFilter,
          currentTrack: { $ne: null },
        },
        {
          $push: {
            queue: track,
          },
          $inc: { stateVersion: 1 },
        },
        { new: true }
      );
    }

    // Neither atomic update succeeded.
    if (!updatedRoom) {
      const room = await Room.findById(roomId);

      if (!room) {
        return res.status(404).json({
          error: "Room not found",
        });
      }

      const isMember = room.members.some(
        (member) => member.user?.toString() === userId
      );

      if (!isMember) {
        return res.status(403).json({
          error: "You must be a member of the room to add songs",
        });
      }

      const isDuplicate = (existingTrack) =>
        existingTrack?.provider === track.provider &&
        existingTrack?.providerTrackId === track.providerTrackId;

      if (
        isDuplicate(room.currentTrack) ||
        room.queue.some(isDuplicate)
      ) {
        return res.status(409).json({
          error: "This song is already in the room",
        });
      }

      return res.status(409).json({
        error: "Could not update the queue. Please try again.",
      });
    }

    // Broadcast the updated room state to everyone.
    await scheduleTrackEnd(updatedRoom);
    const snapshot = toPlaybackSnapshot(updatedRoom);

    const io = getIo();
    io.to(roomId).emit("song-added", snapshot);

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

    for (let attempt = 0; attempt < 2; attempt += 1) {
    const room = await Room.findById(roomId);
    if (!room) return res.status(404).json({ error: "Room not found" });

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
    // Queue ko stale document se save nahi karte; scheduler transition ko overwrite nahi karna hai.
    const updatedRoom = await Room.findOneAndUpdate(
      { _id: roomId, stateVersion: room.stateVersion, "queue._id": songId },
      { $pull: { queue: { _id: songId } }, $inc: { stateVersion: 1 } },
      { new: true, runValidators: true }
    );
    if (!updatedRoom) continue;
    await scheduleTrackEnd(updatedRoom);
    // Notify everyone in the room about the updated queue.
    const io = getIo();
   const snapshot = toPlaybackSnapshot(updatedRoom);

io.to(roomId).emit("song-removed", snapshot);

return res.status(200).json(snapshot);
    }

    return res.status(409).json({ error: "Queue changed concurrently. Please retry." });

  } catch (error) {

    console.error(error);


    return res.status(500).json({
      error: "Failed to remove song"
    });
  }
};
