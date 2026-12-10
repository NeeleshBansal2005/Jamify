//this file is responsible for tracking room presence in redis. It uses a combination of sets and sorted sets to track which users are connected to which rooms, and to manage a grace period for reconnecting after a disconnect.

//Very imp:Ismein Redis par per-room, per-user socket IDs track hote hain, aur ek sorted set mein grace deadlines track hote hain. Jab user ka last socket disconnect hota hai, to ek grace period start hota hai jisme user ko reconnect karne ka time milta hai. Agar user is grace period ke andar reconnect nahi karta, to uska presence cleanup worker  remove kar deta hai.
import redisClient from "../database/redis.js";

const RECONNECT_GRACE_MS = Number(process.env.ROOM_RECONNECT_GRACE_MS || 15000); //we allow a 15 second grace period for reconnecting after a disconnect, to account for temporary network issues or page refreshes. This value can be configured via the ROOM_RECONNECT_GRACE_MS environment variable.
const PRESENCE_PREFIX = "jamify:room-presence"; //
const GRACE_INDEX_KEY = `${PRESENCE_PREFIX}:grace-deadlines`;

const socketSetKey = (roomId, userId) =>
  `${PRESENCE_PREFIX}:${roomId}:${userId}:sockets`;
const roomUserKey = (roomId, userId) => `${roomId}:${userId}`;

const REGISTER_SOCKET_SCRIPT = `
  local added = redis.call("SADD", KEYS[1], ARGV[1])
  redis.call("ZREM", KEYS[2], ARGV[2])
  return added
`;
const UNREGISTER_SOCKET_SCRIPT = `
  redis.call("SREM", KEYS[1], ARGV[1])
  local remaining = redis.call("SCARD", KEYS[1])
  if remaining == 0 then
    redis.call("DEL", KEYS[1])
    redis.call("ZADD", KEYS[2], ARGV[2], ARGV[3])
    return 1
  end
  return 0
`;

export const registerRoomSocket = async ({ roomId, userId, socketId }) => {
  const result = await redisClient.eval(REGISTER_SOCKET_SCRIPT, {
    keys: [socketSetKey(roomId, userId), GRACE_INDEX_KEY],
    arguments: [socketId, roomUserKey(roomId, userId)],
  });
  // Multiple tabs are still one listener in the room.
  return Number(result) === 1;
};

export const unregisterRoomSocket = async ({ roomId, userId, socketId }) => {
  const deadline = Date.now() + RECONNECT_GRACE_MS;
  const result = await redisClient.eval(UNREGISTER_SOCKET_SCRIPT, {
    keys: [socketSetKey(roomId, userId), GRACE_INDEX_KEY],
    arguments: [socketId, String(deadline), roomUserKey(roomId, userId)],
  });
  // Only the final socket starts the reconnect grace period.
  return Number(result) === 1;
};

export const getRoomReconnectGraceMs = () => RECONNECT_GRACE_MS;

// Redis is the durable queue of disconnects waiting for their grace period.
export const getDueRoomGraceEntries = async (now = Date.now(), limit = 50) =>
  redisClient.zRangeByScore(GRACE_INDEX_KEY, 0, now, {
    LIMIT: { offset: 0, count: limit },
  });

export const claimRoomGraceEntry = async (entry, workerId) =>
  redisClient.set(`${PRESENCE_PREFIX}:lock:${entry}`, workerId, { NX: true, PX: 10000 });

export const isRoomSocketConnected = async (roomId, userId) =>
  (await redisClient.sCard(socketSetKey(roomId, userId))) > 0;

export const getRoomGraceDeadline = async (entry) =>  // This function retrieves the grace period deadline for a specific room-user entry from Redis. It checks the sorted set of grace deadlines and returns the score (timestamp) associated with the entry, which indicates when the grace period expires. If the entry does not exist, it returns null.
  redisClient.zScore(GRACE_INDEX_KEY, entry); 

export const clearRoomGraceEntry = async (entry) =>
  redisClient.zRem(GRACE_INDEX_KEY, entry);

// A refresh calls the REST join endpoint before it opens its socket.
// Cancel the old deadline here so the cleanup worker cannot treat the refresh
// as an abandoned listener during that small gap.
export const cancelRoomGraceDeadline = (roomId, userId) =>
  clearRoomGraceEntry(roomUserKey(roomId, userId));

// Explicit Leave removes every tab at once; it should not start a grace timer.
export const clearRoomUserPresence = async (roomId, userId) => {
  await redisClient.del(socketSetKey(roomId, userId));
  await clearRoomGraceEntry(roomUserKey(roomId, userId));
};

export const releaseRoomGraceClaim = async (entry, workerId) => {
  await redisClient.eval(
    `
      if redis.call("GET", KEYS[1]) == ARGV[1] then
        return redis.call("DEL", KEYS[1])
      end
      return 0
    `,
    {
      keys: [`${PRESENCE_PREFIX}:lock:${entry}`],
      arguments: [workerId],
    }
  );
};