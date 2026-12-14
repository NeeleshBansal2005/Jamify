import dotenv from "dotenv";
import express from "express";
import roomRoutes from "./routes/rooms.js";
import cors from "cors";
import http from "http";
import { Server } from "socket.io";
import spotifyRoutes from "./routes/SpotifyRoutes.js";
import { setIo } from "./socket/socketManager.js";
import connectDB from "./database/db.js";
import authRoutes from "./routes/authRoutes.js";
import cookieParser from "cookie-parser";
import { connectRedis } from "./database/redis.js";
import musicRoutes from "./routes/musicRoutes.js";
import jwt from "jsonwebtoken";
import cookie from "cookie";
import Room from "./models/Room.js";
import { leaveRoomService } from "./services/roomService.js";
import { getRoomPresentation, presentRoomMembers } from "./services/roomPresentationService.js";
import { startPlaybackScheduler,recoverTrackDeadlines } from "./services/playbackSchedulerService.js";
import {
  registerRoomSocket,
  unregisterRoomSocket,
  getDueRoomGraceEntries,
  claimRoomGraceEntry,
  isRoomSocketConnected,
  getRoomGraceDeadline,
  clearRoomGraceEntry,
  releaseRoomGraceClaim,
} from "./services/roomPresenceService.js";

import dns from "node:dns/promises";
dns.setServers(["1.1.1.1", "8.8.8.8"]);
dns.setDefaultResultOrder("ipv4first");
dotenv.config({ path: "./.env" });

const app = express();
const server = http.createServer(app);
const port = process.env.PORT || 5000;
const clientOrigin = process.env.CLIENT_ORIGIN || "http://localhost:5173";

const io = new Server(server, {
  cors: {
    origin: clientOrigin,
    methods: ["GET", "POST"],
    credentials: true,
  },
});
setIo(io);

io.use((socket, next) => {
  const cookies = cookie.parse(socket.handshake.headers.cookie || "");
  const token = cookies.accessToken;

  if (!token) {
    return next(new Error("Authentication error: access token missing"));
  }

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    socket.data.userId = decoded.id;
    next();
  } catch {
    return next(new Error("Authentication error: invalid token"));
  }
});

io.on("connection", (socket) => {
  socket.data.joinedRoomIds = new Set();

  console.log("User connected:", socket.data.userId);

  socket.on("join-room", async (roomId) => {
    try {
      const room = await Room.findById(roomId);

      if (!room) {
        socket.emit("room-join-error", { message: "Room does not exist" });
        return;
      }

      const isMember = room.members.some(
        (member) => member.user.toString() === socket.data.userId.toString()
      );

      if (!isMember) {
        socket.emit("room-join-error", {
          message: "Join this room before connecting to its playback",
        });
        return;
      }

      const isFirstSocket = await registerRoomSocket({
        roomId: roomId.toString(),
        userId: socket.data.userId.toString(),
        socketId: socket.id,
      });

      socket.join(roomId);
      socket.data.joinedRoomIds.add(roomId.toString());

      const roomSnapshot = await getRoomPresentation(roomId);

      if (!roomSnapshot) {
        socket.leave(roomId);
        socket.data.joinedRoomIds.delete(roomId.toString());
        await unregisterRoomSocket({
          roomId: roomId.toString(),
          userId: socket.data.userId.toString(),
          socketId: socket.id,
        });
        socket.emit("room-join-error", { message: "Room no longer exists" });
        return;
      }

      socket.emit("room-joined", {
        roomId,
        room: roomSnapshot,
      });

      if (isFirstSocket) {
        const member = roomSnapshot.users.find(
          (entry) => entry.id === socket.data.userId.toString()
        );
        socket.to(roomId).emit("user-joined", {
          userId: socket.data.userId,
          user: member || { id: socket.data.userId, name: "Listener", avatar: "" },
        });
      }
    } catch (error) {
      console.error("Room join failed:", error);
      socket.emit("room-join-error", {
        message: "Failed to join the realtime room",
      });
    }
  });

  socket.on("disconnect", async (reason) => {
    console.log("User disconnected:", socket.data.userId, `(${reason})`);

    const roomIds = [...(socket.data.joinedRoomIds || [])];
    await Promise.all(
      roomIds.map(async (roomId) => {
        try {
          const lastSocket = await unregisterRoomSocket({
            roomId,
            userId: socket.data.userId.toString(),
            socketId: socket.id,
          });

          if (lastSocket) {
            // The member remains in MongoDB during this grace period. A
            // reconnect cancels the deadline atomically in Redis.
            io.to(roomId).emit("user-disconnected", {
              userId: socket.data.userId,
              reconnectGraceMs: Number(process.env.ROOM_RECONNECT_GRACE_MS || 15000),
            });
          }
        } catch (error) {
          console.error("Failed to update room presence:", error);
        }
      })
    );
  });
});

app.use(cors({ origin: clientOrigin, credentials: true }));
app.use(express.json());
app.use(cookieParser());

app.use("/rooms", roomRoutes);
app.use("/spotify", spotifyRoutes);
app.use("/auth", authRoutes);
app.use("/music", musicRoutes);

// Redis keeps the deadlines; this worker only checks for work regularly.
// A short-lived lock stops two backend instances handling the same member.
const processExpiredRoomMemberships = async () => { // This function checks for room members whose grace period has expired and processes their removal from the room. It retrieves due entries from Redis, claims them for processing, and then checks if the user has reconnected or if they should be removed from the room in MongoDB. It also handles emitting events to notify other users in the room about the changes.
  const entries = await getDueRoomGraceEntries();
  await Promise.all(entries.map(async (entry) => {
    const [roomId, userId] = entry.split(":");
    if (!roomId || !userId) {
      await clearRoomGraceEntry(entry);
      return;
    }

    const workerId = `${process.pid}:${Date.now()}:${Math.random()}`; // Unique identifier for this worker instance
    const claimed = await claimRoomGraceEntry(entry, workerId); // Attempt to claim the entry for processing. If another worker has already claimed it, this will return null.
    if (!claimed) return;

    try {
      // A reconnect cancels the deadline. Recheck it and live sockets before
      // touching MongoDB so an old disconnect cannot evict an active listener.
      const deadline = await getRoomGraceDeadline(entry);
      if (deadline === null || Number(deadline) > Date.now()) return;
      if (await isRoomSocketConnected(roomId, userId)) {
        await clearRoomGraceEntry(entry);
        return;
      }

      const previousRoom = await Room.findById(roomId) //this query retrieves the previous state of the room from MongoDB, including the host and members, to determine if the user should be removed and to notify other users in the room about the change. It uses Mongoose's `select` and `populate` methods to get the necessary fields and related user information
        .select("host members")
        .populate("members.user", "username")
        .lean(); 
      if (!previousRoom) {
        await clearRoomGraceEntry(entry);// If the room no longer exists, clear the grace entry and return. This prevents further processing for a non-existent room.
        return;
      }

      const previousHostId = previousRoom.host?.toString(); // Store the previous host ID to check later if the host has changed after the user is removed.
      try {
        const updatedRoom = await leaveRoomService(roomId, userId); //this service call attempts to remove the user from the room in MongoDB. If the user was the last member, it may result in the room being closed. The service returns the updated room state or null if the room was closed.
        if (!updatedRoom) {
          io.to(roomId).emit("room-closed", { roomId, reason: "empty" });
        } else {
          const members = presentRoomMembers(updatedRoom);
          const payload = {
            roomId, host: updatedRoom.host, members, users: members,
            stateVersion: updatedRoom.stateVersion, updatedAt: updatedRoom.updatedAt,
          };
          io.to(roomId).emit("members-updated", payload);
          const departedMember = previousRoom.members.find(
            (member) => member.user?._id?.toString() === userId
          );
          io.to(roomId).emit("user-left", {
            userId,
            name: departedMember?.user?.username || "A listener",
          });
          if (previousHostId !== updatedRoom.host?.toString()) {
            io.to(roomId).emit("host-changed", {
              previousHostId, host: updatedRoom.host, members,
              stateVersion: updatedRoom.stateVersion,
            });
          }
        }
      } catch (error) {
        // A previous pass may have removed the member before the process restarted.
        if (error.statusCode !== 400 && error.statusCode !== 404) throw error;
      }

      // Keep the deadline until MongoDB has accepted the membership change.
      await clearRoomGraceEntry(entry);
    } catch (error) {
      console.error("Room reconnect-grace cleanup failed:", error);
    } finally {
      await releaseRoomGraceClaim(entry, workerId); // Release the lock on the entry so other workers can process it if needed. This ensures that even if an error occurs during processing, the entry can be retried later.
    }
  }));
};
const startServer = async () => {
  try {
    await connectDB();
    await connectRedis();

    await recoverTrackDeadlines(); // Recover any track deadlines that may have been lost during a server restart.
    await startPlaybackScheduler(); // Start the playback scheduler

    // Run immediately after startup, then poll Redis for expired grace periods.
    processExpiredRoomMemberships().catch((error) =>
      console.error("Room presence worker failed:", error)
    );
    setInterval(() => {
      processExpiredRoomMemberships().catch((error) =>
        console.error("Room presence worker failed:", error)
      );
    }, 1000).unref();

    server.listen(port, () => {
      console.log(`Server running on port ${port}`);
    });
  } catch (error) {
    console.error("Failed to start server:", error);
    process.exit(1);
  }
};

startServer();
