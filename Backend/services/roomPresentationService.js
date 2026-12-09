//this file contains functions to present room and member data in a format suitable for API responses or socket events. It transforms raw database documents into structured objects that include relevant user information, such as username, avatar, and host status. The functions also handle the conversion of room data into a playback snapshot format for consistent presentation across different parts of the application.
import Room from "../models/Room.js";
import { toPlaybackSnapshot } from "../utils/playback.js";

const presentMember = (member, hostId) => {
  const profile = member.user || {};
  const id = profile._id?.toString() || profile.toString();

  return {
    id,
    name: profile.username || "Listener",
    avatar: profile.avatar || "",
    initials: (profile.username || "L").slice(0, 2).toUpperCase(),
    isHost: id === hostId?.toString(),
    joinedAt: member.joinedAt,
  };
};

// REST and socket snapshots use the same member shape, so the listener list
// doesn't briefly disappear while a page is loading or reconnecting.
export const getRoomPresentation = async (roomId) => {
  const room = await Room.findById(roomId)
    .populate("members.user", "username avatar")
    .lean();

  if (!room) return null;

  const users = room.members.map((member) =>
    presentMember(member, room.host)
  );

  return {
    ...toPlaybackSnapshot(room),
    users,
    members: users,
    listenerCount: users.length,
  };
};

export const presentRoomMembers = (room) =>
  (room?.members || []).map((member) =>
    presentMember(member, room.host)
  );
