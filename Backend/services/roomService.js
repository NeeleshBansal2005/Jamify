import Room from "../models/Room.js";

const httpError = (message, statusCode) => {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
};

export const createRoomService = async ({ name, genre, vibe, userId }) =>
  Room.create({
    name,
    genre,
    vibe,
    host: userId,
    members: [{ user: userId }],
  });

export const joinRoomService = async (roomId, userId) => {
  const room = await Room.findById(roomId);
  if (!room) throw httpError("Room doesn't exist", 404);

  const alreadyMember = room.members.some(
    (member) => member.user.toString() === userId.toString()
  );
  if (alreadyMember) return room;

  room.members.push({ user: userId });
  await room.save();
  return room;
};

// A room is a single MongoDB document, so removing a member and changing its
// host can be one atomic update. Playback fields are deliberately untouched.
export const leaveRoomService = async (roomId, userId) => {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const room = await Room.findById(roomId).lean();
    if (!room) throw httpError("Room doesn't exist", 404);

    const member = room.members.find(
      (entry) => entry.user.toString() === userId.toString()
    );
    if (!member) throw httpError("User is not a member of this room", 400);

    const isHost = room.host?.toString() === userId.toString();
    const now = new Date();

    if (isHost) {
      const remaining = room.members
        .filter((entry) => entry.user.toString() !== userId.toString())
        .sort((a, b) => {
          const joinedAt = new Date(a.joinedAt) - new Date(b.joinedAt);
          return joinedAt || a.user.toString().localeCompare(b.user.toString());
        });

      if (remaining.length === 0) {
        const deleted = await Room.deleteOne({
          _id: roomId,
          host: userId,
          members: { $size: 1 },
          "members.user": userId,
        });
        if (deleted.deletedCount === 1) return null;
        continue;
      }

      const nextHostId = remaining[0].user;
      const updated = await Room.updateOne(
        {
          _id: roomId,
          host: userId,
          "members.user": { $all: [userId, nextHostId] },
        },
        {
          $pull: { members: { user: userId } },
          $set: { host: nextHostId, updatedAt: now },
          $inc: { stateVersion: 1 },
        }
      );
      if (updated.modifiedCount === 1) {
        return Room.findById(roomId)
          .populate("members.user", "username avatar")
          .lean();
      }
      continue;
    }

    const updated = await Room.updateOne(
      { _id: roomId, "members.user": userId },
      {
        $pull: { members: { user: userId } },
        $set: { updatedAt: now },
        $inc: { stateVersion: 1 },
      }
    );
    if (updated.modifiedCount === 1) {
      return Room.findById(roomId)
        .populate("members.user", "username avatar")
        .lean();
    }
  }

  throw httpError("Room membership changed concurrently. Please retry.", 409);
};
