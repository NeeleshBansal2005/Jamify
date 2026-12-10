import Room from "../models/Room.js";
import { getIo } from "../socket/socketManager.js";
import { getSongById } from "../services/musicService.js";
import { toPlaybackSnapshot } from "../utils/playback.js";


// ==========================================================
// ADD SONG TO QUEUE
// Only the room host can manage the queue.
// The backend fetches the canonical song data from JioSaavn.
// ==========================================================

export const addSongToQueue = async (req, res) => {

  const { roomId } = req.params;
  const { provider, providerTrackId } = req.body;

  // Provider and track ID are the only music details
  // we need from the client.
  if (!provider || !providerTrackId) {
    return res.status(400).json({
      error: "Missing provider or providerTrackId"
    });
  }
  

  
  if (provider !== "jiosaavn") {
    return res.status(400).json({
      error: "Unsupported music provider"
    });
  }

  try {

    // Find the room first.
    const room = await Room.findById(roomId);
  console.log("QUEUE ROOM:", room?._id, room?.host, room?.members); 
  console.log("QUEUE USER:", req.user?.id);
    if (!room) {
      return res.status(404).json({
        error: "Room not found"
      });
    }

    // all users in the room can add songs 

    

    // Fetch the canonical track data from our music service
    // instead of trusting metadata/streamUrl sent by the client.
    const song = await getSongById(providerTrackId);

    if (!song) {
      return res.status(404).json({
        error: "Song not found"
      });
    }

    // Make sure the provider returned a usable track.
    if (
      !song.provider ||
      !song.providerTrackId ||
      !song.streamUrl ||
      !song.title ||
      !song.artist ||
      !song.duration
    ) {
      return res.status(400).json({
        error: "Invalid track data"
      });
    }

    // Add the authenticated user on the server side.
    // We do not trust addedBy coming from the frontend.
    const track = {
      ...song,
      addedBy: req.user.id
    };
    const isMember = room.members.some(member => member.toString() === req.user.id.toString());
    if (!isMember) {
      return res.status(403).json({
        error: "You must be a member of the room to add songs"
      });
    }

    // Queue stores only upcoming songs.
    // If nothing is currently playing, the first song becomes currentTrack.
    if (!room.currentTrack) {
      room.currentTrack = track;
      room.playbackPosition=0; // Reset playback position to 0 for the new track
      room.playbackStartedAt= new Date(); // Set playbackStartedAt to the current timestamp for the new track
      room.isPlaying = true;
    } else {
      room.queue.push(track);
    }
console.log("TRACK BEFORE SAVE:", JSON.stringify(track, null, 2));
    await room.save();

    // Notify all connected users in this room.
    const io = getIo();
    // Queue update ke saath current playback timeline bhi broadcast karo.
const snapshot = toPlaybackSnapshot(room);

io.to(roomId).emit("song-added", snapshot); // Emit the updated playback snapshot to all clients in the room

return res.status(200).json(snapshot);

  } catch (error) {

console.error("ADD SONG ERROR:", error);
  console.error("VALIDATION ERRORS:", error.errors);
    return res.status(500).json({
      error: "Failed to add song"
    });
  }
};


// ==========================================================
// REMOVE SONG FROM QUEUE
// Only the room host can remove queued songs.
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
    const isHost = room.host.toString() === req.user.id.toString();
    const isSongOwner = room.queue[songIndex]?.addedBy?.toString() === req.user.id.toString(); // determine if the user is the one who added the song to the queue


      

    if (songIndex === -1) {
      return res.status(404).json({
        error: "Song not found in queue"
      });
    }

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
//notify console.error() error ,  show us who 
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
