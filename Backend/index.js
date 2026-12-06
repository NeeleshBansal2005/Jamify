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
import User from "./models/user.js";
import { toPlaybackSnapshot } from "./utils/playback.js";
import {
  registerRoomSocket,
  unregisterRoomSocket,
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

      const roomSnapshot = await Room.findById(roomId).lean();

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
        room: toPlaybackSnapshot(roomSnapshot),
      });

      // Multiple tabs count as one listener. Only the first live socket
      // announces a user-level join to the rest of the room.
      if (isFirstSocket) {
        const joinedUser = await User.findById(socket.data.userId)
          .select("username avatar")
          .lean();

        io.to(roomId).emit("user-joined", {
          userId: socket.data.userId,
          user: joinedUser
            ? { id: socket.data.userId, name: joinedUser.username, avatar: joinedUser.avatar }
            : { id: socket.data.userId, name: "Listener", avatar: "" },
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

const startServer = async () => {
  try {
    await connectDB();
    await connectRedis();

    server.listen(port, () => {
      console.log(`Server running on port ${port}`);
    });
  } catch (error) {
    console.error("Failed to start server:", error);
    process.exit(1);
  }
};

startServer();
