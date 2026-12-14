//Redis sorted set aur scheduling functions
//ZREM:removes a member from a sorted set 
// Hum naming convention use kar rahe hain:
//jamify: = application namespace
//track-deadlines = data ka purpose

import redisClient from "../database/redis.js";
import {getPlaybackPosition} from "../utils/playback.js";
import Room from "../models/Room.js";
import { randomUUID } from "crypto";
import { getIo } from "../socket/socketManager.js";
import { toPlaybackSnapshot } from "../utils/playback.js";

const DEADLINE_KEY = "jamify:track-deadlines"; // Redis sorted set key for track deadlines , Redis Sorted Set ka naam, jisme scheduled rooms store honge.
const DEADLINE_VERSION_PREFIX = "jamify:track-deadlines:version:";
const LOCK_PREFIX = "jamify:track-deadlines:lock:"; //prefix for Redis lock keys to prevent concurrent modifications
const WORKER_INTERVAL = 1000; // Interval for the worker to check for expired deadlines (in milliseconds)
const LOCK_TTL = 10000;// Time-to-live for the lock (in milliseconds)

//redis me use room ke liye track end schedule krna 
const deadlineVersionKey = (roomId) => `${DEADLINE_VERSION_PREFIX}${roomId}`;

const SCHEDULE_DEADLINE_SCRIPT = `
    local existing = redis.call("GET", KEYS[2])
    local requested = tonumber(ARGV[1])
    if existing and tonumber(existing) > requested then return 0 end
    if existing then redis.call("ZREM", KEYS[1], ARGV[2] .. ":" .. existing) end
    redis.call("ZREM", KEYS[1], ARGV[2])
    redis.call("ZADD", KEYS[1], ARGV[3], ARGV[2] .. ":" .. ARGV[1])
    redis.call("SET", KEYS[2], ARGV[1])
    return 1
`;

const UNSCHEDULE_DEADLINE_SCRIPT = `
    local existing = redis.call("GET", KEYS[2])
    local requested = tonumber(ARGV[1])
    if existing and tonumber(existing) > requested then return 0 end
    if existing then redis.call("ZREM", KEYS[1], ARGV[2] .. ":" .. existing) end
    -- Legacy member bhi yahin clear hota hai, lekin newer generation kabhi delete nahi hoti.
    redis.call("ZREM", KEYS[1], ARGV[2])
    -- Version marker ko thodi der rakhte hain, warna purana worker pause ke baad deadline wapas laga sakta hai.
    redis.call("SET", KEYS[2], ARGV[1], "PX", 86400000)
    return 1
`;

// Redis member mein stateVersion rakhte hain, taaki purana worker naya deadline delete na kare.
export const scheduleTrackEnd = async (room)=>{
    const roomId = room._id.toString();
    const stateVersion = Number(room.stateVersion);

    //if no current track or track paused, remove existing deadline
    if(!room.currentTrack ||!room.isPlaying){
        await unscheduleTrackEnd(roomId, stateVersion);
        return;
    }

    const currentPlaybackPosition = getPlaybackPosition(room);
    const duration = Number(room.currentTrack.duration);
    const remainingTime = duration - currentPlaybackPosition;

   if (
        !Number.isFinite(duration) ||
        duration <= 0 ||
        !Number.isFinite(currentPlaybackPosition) ||
        currentPlaybackPosition < 0 // Check for invalid duration or playback position
    ) {
        await unscheduleTrackEnd(roomId, stateVersion);
        return;
    }
    
    const deadline = Date.now() + Math.max(0, remainingTime) * 1000; //math max for ensuring overdue track is immediately scheduled 
    await redisClient.eval(SCHEDULE_DEADLINE_SCRIPT, {
        keys: [DEADLINE_KEY, deadlineVersionKey(roomId)],
        arguments: [stateVersion.toString(), roomId, deadline.toString()]
    });
}

export const unscheduleTrackEnd = async (roomId, stateVersion) => {
    const id = roomId.toString();
    if (!Number.isFinite(Number(stateVersion))) {
        await redisClient.zRem(DEADLINE_KEY, id);
        return;
    }
    await redisClient.eval(UNSCHEDULE_DEADLINE_SCRIPT, {
        keys: [DEADLINE_KEY, deadlineVersionKey(id)],
        arguments: [Number(stateVersion).toString(), id]
    });
};

const parseDeadlineMember = (member) => {
    const separator = member.lastIndexOf(":");
    if (separator === -1) return { roomId: member, stateVersion: null };
    const stateVersion = Number(member.slice(separator + 1));
    return Number.isFinite(stateVersion)
        ? { roomId: member.slice(0, separator), stateVersion }
        : { roomId: member, stateVersion: null };
};

// Lua script to release the lock only if the value matches the workerId
const RELEASE_LOCK_SCRIPT = `
    if redis.call("GET", KEYS[1]) == ARGV[1] then
        return redis.call("DEL", KEYS[1])
    else
        return 0
    end
`;

//now we will create a worker that will check for expired deadlines and trigger the track end event for the corresponding rooms.
export const processDueTracks = async () => {
    const now = Date.now();
    const dueRooms=await redisClient.zRangeByScore( //fetch rooms with deadlines that have passed
        DEADLINE_KEY,
        "-inf",//lowest deadline score
       now,//current timestamp as the upper limit
        {limit:{offset:0,count:50}}
    )
    //now we process each due room, acquire a lock to prevent concurrent processing, and trigger the track end event. , we'll implement distributed locking using Redis to ensure that only one instance of the worker processes a room at a time. we store a unique workerId as the lock value .
//- NX: Acquire only if lock doesn't exist.    - PX: Automatically expire after the specified milliseconds.

    for(const dueMember of dueRooms){
        const { roomId, stateVersion } = parseDeadlineMember(dueMember);
        //generate worker Id
        const workerId = randomUUID();
        //create a lock key for the room
        const lockKey = `${LOCK_PREFIX}${roomId}`;

        //try to acquire the lock
        const lockAcquired = await redisClient.set(lockKey, workerId, {
            NX: true,
            PX: LOCK_TTL
        });
    if(!lockAcquired){
        //lock not acquired, another worker is processing this room, skip to the next room
        continue;
    }
    try{
        //lock acquired, process the room
        let updatedRoom;
        try {
            updatedRoom = await advanceTrackIfDue(roomId, stateVersion);
        } catch (error) {
            if (error?.name === "CastError") {
                await redisClient.zRem(DEADLINE_KEY, dueMember);
                continue;
            }
            throw error;
        }
        if (updatedRoom) {

    // Notify all connected listeners about the track transition
    try {
        const io = getIo();

        io.to(roomId).emit(
            "track-skipped",
            toPlaybackSnapshot(updatedRoom)
        );
    } catch (error) {
        console.error("Socket emission failed:", error);
    }

    // Update the next track's deadline
    if (updatedRoom.currentTrack && updatedRoom.isPlaying) {
        await scheduleTrackEnd(updatedRoom);
    } else {
        await unscheduleTrackEnd(roomId, updatedRoom.stateVersion);
    }
        } else {
            // This deadline may belong to a paused, skipped, deleted, or
            // otherwise changed room. Reconcile the sorted-set member from
            // MongoDB instead of leaving an already-due member to be retried
            // on every worker tick.
            let currentRoom;
            try {
                currentRoom = await Room.findById(roomId);
            } catch (error) {
                // A malformed/deleted room id can only be a stale Redis entry.
                await redisClient.zRem(DEADLINE_KEY, dueMember);
                currentRoom = null;
            }

            if (currentRoom) {
                await scheduleTrackEnd(currentRoom);
            } else {
                await redisClient.zRem(DEADLINE_KEY, dueMember);
            }
        }}
    catch(error){
        console.error(`Error processing room ${roomId}:`, error);
    }
    finally{
        //release the lock only if we still own it (i.e., the lock value matches our workerId)
       //lua script to atomically check the lock value and delete it if it matches
         try { //x
                await redisClient.eval(
                    RELEASE_LOCK_SCRIPT,
                    {
                        keys: [lockKey],
                        arguments: [workerId]
                    }
                );
            } catch (error) {
                console.error(
                    `Failed to release lock for room ${roomId}:`,
                    error
                );
            }
    }
}
};



export const advanceTrackIfDue = async (roomId, expectedDeadlineVersion = null) => {
    // Read the current room state from MongoDB
    const room = await Room.findById(roomId);

    if (!room || !room.currentTrack || !room.isPlaying) {
        return null;
    }

    if (expectedDeadlineVersion !== null && room.stateVersion !== expectedDeadlineVersion) {
        return null;
    }

    const currentPosition = getPlaybackPosition(room);
    const duration = Number(room.currentTrack.duration);

    // Make sure the track has actually finished
    if (
        !Number.isFinite(duration) ||
        duration <= 0 ||
        !Number.isFinite(currentPosition) ||
        currentPosition < 0 ||
        currentPosition < duration
    ) {
        return null;
    }

    // Capture the state we're expecting to update
    const expectedVersion = room.stateVersion;
    const expectedTrackId = room.currentTrack.providerTrackId;
    const expectedStartTime = room.playbackStartedAt;

    const nextTrack = room.queue[0] ?? null; // Get the next track from the queue, or null if the queue is empty
    const remainingQueue = room.queue.slice(1);

    const now = new Date();

    // Only update if nobody has changed the room since our read
    const updatedRoom = await Room.findOneAndUpdate(
        {
            _id: roomId,
            stateVersion: expectedVersion,
            isPlaying: true,
            "currentTrack.providerTrackId": expectedTrackId,
            playbackStartedAt: expectedStartTime
        },
        {
            $set: {
                currentTrack: nextTrack,
                queue: remainingQueue,
                isPlaying: Boolean(nextTrack),
                playbackPosition: 0,
                playbackStartedAt: nextTrack ? now : null
            },
            $inc: {
                stateVersion: 1 //increment the state version to reflect the update
            }
        },
        {
            new: true,
            runValidators: true
        }
    )

    // null means another operation changed the room first
    return updatedRoom;
};
let isProcessing = false; // Flag to prevent overlapping executions of the worker
export const startPlaybackScheduler = () => {
    const worker = setInterval(async () => {

        // Prevent overlapping executions in this process
        if (isProcessing) return; // If the worker is already processing, skip this interval

        isProcessing = true;

        try {// Call the function to process due tracks(execute worker logic)
            await processDueTracks();
        } catch (error) {
            console.error("Playback scheduler error:", error);
        } finally {//Rest the processing flag to allow the next interval to run
            isProcessing = false;
        }

    }, WORKER_INTERVAL);// Run the worker at the specified interval

    worker.unref();

    return worker;
};

// Backwards-compatible name for callers that imported the original worker
// function directly.
export const startPlaybackSchedulerWorker = startPlaybackScheduler;
export const recoverTrackDeadlines = async () => {//recover track deadlines for all rooms in the database, useful after a server restart or crash
    const activeRooms = await Room.find({ //restart ke baad, active rooms ko recover karne ke liye, jisme current track hai aur playback chal raha hai
        currentTrack: { $ne: null },
        isPlaying: true
    });

    for (const room of activeRooms) {
        await scheduleTrackEnd(room);
    }

    console.log(
        `Playback scheduler recovered ${activeRooms.length} active rooms`
    );
};
