import redisClient from "../database/redis.js";

const RECONNECT_GRACE_MS = Number(process.env.ROOM_RECONNECT_GRACE_MS || 15000);
const PRESENCE_PREFIX = "jamify:room-presence";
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

  // 1 means this is the user's first live socket in this room.
  return Number(result) === 1;
};

export const unregisterRoomSocket = async ({ roomId, userId, socketId }) => {
  const deadline = Date.now() + RECONNECT_GRACE_MS;
  const result = await redisClient.eval(UNREGISTER_SOCKET_SCRIPT, {
    keys: [socketSetKey(roomId, userId), GRACE_INDEX_KEY],
    arguments: [
      socketId,
      String(deadline),
      roomUserKey(roomId, userId),
    ],
  });

  // true means the user's final socket disconnected and grace has started.
  return Number(result) === 1;
};

export const getRoomReconnectGraceMs = () => RECONNECT_GRACE_MS;
