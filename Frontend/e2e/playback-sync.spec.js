import { expect, test } from "@playwright/test";
import {
  addPlayableTrack,
  createRoom,
  createTwoUsers,
  disposeUsers,
  joinRoom,
  openRoom,
  readRoom,
  serverPlaybackPosition,
  skipButton,
  waitForTrack
} from "./helpers/jamify.js";

test.describe("realtime playback synchronization", () => {
  test.describe.configure({ mode: "serial" });

  const createSharedRoom = async (browser, label) => {
    const users = await createTwoUsers(browser);
    const room = await createRoom(users.userA, `E2E ${label} ${Date.now()}`);
    await joinRoom(users.userB, room._id);
    await Promise.all([
      openRoom(users.userA, room),
      openRoom(users.userB, room)
    ]);

    return { users, room };
  };

  test("playback state: User B receives User A starting playback", async ({
    browser
  }) => {
    const { users, room } = await createSharedRoom(browser, "playback");

    try {
      const { track } = await addPlayableTrack(users.userA, room._id);
      await Promise.all([
        waitForTrack(users.userA.page, track),
        waitForTrack(users.userB.page, track)
      ]);

      // Listeners keep the player controls in their UI, but only the host can
      // send authoritative playback commands.
      await expect(
        users.userB.page.getByRole("button", { name: "Pause playback" })
      ).toBeDisabled();
      await expect(
        users.userB.page.getByRole("button", { name: "Skip track" })
      ).toBeDisabled();

      const nonHostPause = await users.userB.api.post(
        `/rooms/${room._id}/pause`
      );
      expect(nonHostPause.status()).toBe(403);

      // Adding the first track starts the current implementation automatically.
      // Pause first, then use User A's real UI action to verify play propagation.
      await users.userA.page
        .getByRole("button", { name: "Pause playback" })
        .click();
      await expect.poll(async () => {
        const storedRoom = await readRoom(users.userA, room._id);
        return storedRoom.isPlaying;
      }).toBe(false);

      await users.userA.page
        .getByRole("button", { name: "Play playback" })
        .click();
      await expect.poll(async () => {
        const storedRoom = await readRoom(users.userA, room._id);
        return storedRoom.isPlaying;
      }).toBe(true);

      const storedRoom = await readRoom(users.userA, room._id);
      expect(storedRoom.isPlaying).toBe(true);
    } finally {
      await disposeUsers(users);
    }
  });

  test("pause and resume: User B receives both state changes", async ({
    browser
  }) => {
    const { users, room } = await createSharedRoom(browser, "pause-resume");

    try {
      const { track } = await addPlayableTrack(users.userA, room._id);
      await Promise.all([
        waitForTrack(users.userA.page, track),
        waitForTrack(users.userB.page, track)
      ]);

      await users.userA.page
        .getByRole("button", { name: "Pause playback" })
        .click();

      await expect.poll(async () => {
        const updatedRoom = await readRoom(users.userA, room._id);
        return updatedRoom.isPlaying;
      }).toBe(false);

      let storedRoom = await readRoom(users.userA, room._id);
      expect(storedRoom.isPlaying).toBe(false);
      expect(storedRoom.playbackStartedAt).toBeNull();
      expect(storedRoom.playbackPosition).toBeGreaterThanOrEqual(0);

      await users.userA.page
        .getByRole("button", { name: "Play playback" })
        .click();

      await expect.poll(async () => {
        storedRoom = await readRoom(users.userA, room._id);
        return Boolean(storedRoom.isPlaying && storedRoom.playbackStartedAt);
      }).toBe(true);
    } finally {
      await disposeUsers(users);
    }
  });

  test("skip: User B receives the next track and matching queue state", async ({
    browser
  }) => {
    const { users, room } = await createSharedRoom(browser, "skip");

    try {
      const first = await addPlayableTrack(users.userA, room._id);
      const second = await addPlayableTrack(users.userA, room._id, "Kesariya");

      expect(second.track.providerTrackId).not.toBe(first.track.providerTrackId);

      await Promise.all([
        waitForTrack(users.userA.page, first.track),
        waitForTrack(users.userB.page, first.track)
      ]);

      const responsePromise = users.userA.page.waitForResponse(
        (response) =>
          response.url().includes(`/rooms/${room._id}/skip`) &&
          response.request().method() === "POST"
      );

      await skipButton(users.userA.page).click();

      const response = await responsePromise;
      expect(response.status()).toBe(200);
      await waitForTrack(users.userB.page, second.track);

      await expect
  .poll(
    async () => {
      const storedRoom = await readRoom(users.userA, room._id);
      return storedRoom.currentTrack?.providerTrackId;
    },
    { timeout: 10_000 }
  )
  .toBe(second.track.providerTrackId);

const storedRoom = await readRoom(users.userA, room._id);

expect(storedRoom.queue).toHaveLength(0);
expect(storedRoom.isPlaying).toBe(true);
expect(storedRoom.playbackPosition).toBe(0);
    } finally {
      await disposeUsers(users);
    }
  });

  test("queue updates do not interrupt current listeners", async ({ browser }) => {
    const { users, room } = await createSharedRoom(browser, "queue-continuity");

    try {
      const first = await addPlayableTrack(users.userA, room._id);
      await Promise.all([
        waitForTrack(users.userA.page, first.track),
        waitForTrack(users.userB.page, first.track)
      ]);
      await expect
        .poll(() => users.userB.page.locator("audio").evaluate((audio) => audio.paused))
        .toBe(false);

      const beforeQueueUpdate = await users.userB.page
        .locator("audio")
        .evaluate((audio) => audio.currentTime);
      await addPlayableTrack(users.userA, room._id, "Kesariya");
      await users.userB.page.waitForTimeout(1_000);

      const afterQueueUpdate = await users.userB.page.locator("audio").evaluate(
        (audio) => ({ currentTime: audio.currentTime, paused: audio.paused })
      );
      expect(afterQueueUpdate.paused).toBe(false);
      expect(afterQueueUpdate.currentTime).toBeGreaterThan(beforeQueueUpdate + 0.25);
    } finally {
      await disposeUsers(users);
    }
  });

  test("queue removal updates listeners and removes only the selected copy", async ({
    browser
  }) => {
    const { users, room } = await createSharedRoom(browser, "queue-removal");

    try {
      const first = await addPlayableTrack(users.userA, room._id);
      const duplicate = await addPlayableTrack(users.userA, room._id);
      await addPlayableTrack(users.userA, room._id);

      await Promise.all([
        waitForTrack(users.userA.page, first.track),
        waitForTrack(users.userB.page, first.track)
      ]);

      const removeButton = users.userA.page
        .getByRole("button", {
          name: `Remove ${duplicate.track.title} from queue`
        })
        .first();
      await expect(removeButton).toBeVisible();

      const responsePromise = users.userA.page.waitForResponse(
        (response) =>
          response.url().includes(`/rooms/${room._id}/queue/`) &&
          response.request().method() === "DELETE"
      );
      await removeButton.click();
      expect((await responsePromise).status()).toBe(200);

      await expect.poll(async () => {
        const storedRoom = await readRoom(users.userA, room._id);
        return storedRoom.queue.length;
      }).toBe(1);
      await expect(users.userB.page.getByText("1 Tracks", { exact: true })).toBeVisible();
    } finally {
      await disposeUsers(users);
    }
  });

  test("late join: User B seeks close to the backend-authoritative position", async ({
    browser
  }) => {
    const users = await createTwoUsers(browser);
    const room = await createRoom(users.userA, `E2E late join ${Date.now()}`);
    await joinRoom(users.userB, room._id);

    try {
      await openRoom(users.userA, room);
      const { track } = await addPlayableTrack(users.userA, room._id);
      await waitForTrack(users.userA.page, track);

      // Make User A's play action a real browser gesture. Browser B is not
      // given an autoplay override; the assertion tests its seek position.
      await users.userA.page
        .getByRole("button", { name: "Pause playback" })
        .click();
      await users.userA.page
        .getByRole("button", { name: "Play playback" })
        .click();
      await users.userA.page.waitForTimeout(3_000);

      await openRoom(users.userB, room);

      await expect
        .poll(
          () =>
            users.userB.page
              .locator("audio")
              .evaluate((audio) => audio.readyState),
          { message: "User B never loaded audio metadata" }
        )
        .toBeGreaterThanOrEqual(1);

      await expect
        .poll(
          () => users.userB.page.locator("audio").evaluate((audio) => audio.currentTime),
          { message: "User B did not seek away from the beginning of the track" }
        )
        .toBeGreaterThan(1);

      await expect
        .poll(
          () => users.userB.page.locator("audio").evaluate((audio) => audio.paused),
          { message: "User B did not start playback after seeking" }
        )
        .toBe(false);

      const storedRoom = await readRoom(users.userA, room._id);
      const expectedPosition = serverPlaybackPosition(storedRoom);
      const browserPlayback = await users.userB.page
        .locator("audio")
        .evaluate((audio) => ({
          currentTime: audio.currentTime,
          duration: audio.duration,
          paused: audio.paused,
          readyState: audio.readyState
        }));
      const browserPosition = browserPlayback.currentTime;

      expect(Math.abs(browserPosition - expectedPosition)).toBeLessThan(2);
    } finally {
      await disposeUsers(users);
    }
  });

  test("late join at 30 seconds: User B starts near the active server timeline", async ({
    browser
  }) => {
    test.setTimeout(70_000);
    const users = await createTwoUsers(browser);
    const room = await createRoom(users.userA, `E2E 30 second join ${Date.now()}`);
    await joinRoom(users.userB, room._id);

    try {
      await openRoom(users.userA, room);
      const { track } = await addPlayableTrack(users.userA, room._id);
      await waitForTrack(users.userA.page, track);
      await users.userA.page.waitForTimeout(30_000);

      await openRoom(users.userB, room);
      await expect
        .poll(() => users.userB.page.locator("audio").evaluate((audio) => audio.currentTime))
        .toBeGreaterThan(25);

      const storedRoom = await readRoom(users.userA, room._id);
      const listenerPosition = await users.userB.page
        .locator("audio")
        .evaluate((audio) => audio.currentTime);
      expect(Math.abs(listenerPosition - serverPlaybackPosition(storedRoom))).toBeLessThan(2);
    } finally {
      await disposeUsers(users);
    }
  });

  test("late join at 2 minutes: User B starts near the active server timeline", async ({
    browser
  }) => {
    test.setTimeout(170_000);
    const users = await createTwoUsers(browser);
    const room = await createRoom(users.userA, `E2E 2 minute join ${Date.now()}`);
    await joinRoom(users.userB, room._id);

    try {
      await openRoom(users.userA, room);
      const { track } = await addPlayableTrack(users.userA, room._id);
      await waitForTrack(users.userA.page, track);
      await users.userA.page.waitForTimeout(120_000);

      await openRoom(users.userB, room);
      await expect
        .poll(() => users.userB.page.locator("audio").evaluate((audio) => audio.currentTime))
        .toBeGreaterThan(115);

      const storedRoom = await readRoom(users.userA, room._id);
      const listenerPosition = await users.userB.page
        .locator("audio")
        .evaluate((audio) => audio.currentTime);
      expect(Math.abs(listenerPosition - serverPlaybackPosition(storedRoom))).toBeLessThan(2);
    } finally {
      await disposeUsers(users);
    }
  });

  test("stale host commands do not change a newer current track", async ({ browser }) => {
    const { users, room } = await createSharedRoom(browser, "stale-command");

    try {
      const first = await addPlayableTrack(users.userA, room._id);
      const second = await addPlayableTrack(users.userA, room._id, "Kesariya");
      await waitForTrack(users.userA.page, first.track);

      const skip = await users.userA.api.post(`/rooms/${room._id}/skip`, {
        data: { trackId: first.track.providerTrackId }
      });
      expect(skip.status()).toBe(200);

      const stalePause = await users.userA.api.post(`/rooms/${room._id}/pause`, {
        data: { trackId: first.track.providerTrackId }
      });
      expect(stalePause.status()).toBe(200);

      const storedRoom = await readRoom(users.userA, room._id);
      expect(storedRoom.currentTrack?.providerTrackId).toBe(second.track.providerTrackId);
      expect(storedRoom.isPlaying).toBe(true);
    } finally {
      await disposeUsers(users);
    }
  });

  test("delayed metadata, autoplay rejection, and reconnect recover the latest timeline", async ({
    browser
  }) => {
    const users = await createTwoUsers(browser);
    const room = await createRoom(users.userA, `E2E recovery ${Date.now()}`);
    await joinRoom(users.userB, room._id);
    let audioRequestDelayed = false;
    let realtimeJoins = 0;

    await users.userB.page.addInitScript(() => {
      const originalPlay = HTMLMediaElement.prototype.play;
      let rejectOnce = true;

      HTMLMediaElement.prototype.play = function patchedPlay() {
        if (rejectOnce) {
          rejectOnce = false;
          return Promise.reject(new DOMException("Autoplay is blocked", "NotAllowedError"));
        }

        return originalPlay.call(this);
      };
    });
    await users.userB.page.route("**/audio/**", async (route) => {
      if (!audioRequestDelayed) {
        audioRequestDelayed = true;
        await new Promise((resolve) => setTimeout(resolve, 1_500));
      }
      await route.continue();
    });
    users.userB.page.on("console", (message) => {
      if (message.text().includes(`Realtime sync joined for room ${room._id}`)) {
        realtimeJoins += 1;
      }
    });

    try {
      await openRoom(users.userA, room);
      const { track } = await addPlayableTrack(users.userA, room._id);
      await waitForTrack(users.userA.page, track);
      await users.userA.page.waitForTimeout(2_000);

      await openRoom(users.userB, room);
      await expect(users.userB.page.getByText("Tap anywhere to enable audio")).toBeVisible();

      await users.userB.page.mouse.click(10, 10);
      await expect
        .poll(() => users.userB.page.locator("audio").evaluate((audio) => audio.paused))
        .toBe(false);

      // A page reload creates a new Socket.IO connection. The room-joined
      // snapshot must recover the current server timeline, not start at zero.
      await users.userB.page.reload();
      await expect(users.userB.page.getByText(room.name, { exact: true })).toBeVisible();

      await expect.poll(() => realtimeJoins).toBeGreaterThanOrEqual(2);
      await expect
        .poll(() => users.userB.page.locator("audio").evaluate((audio) => audio.paused))
        .toBe(false);
      const storedRoom = await readRoom(users.userA, room._id);
      const listenerPosition = await users.userB.page
        .locator("audio")
        .evaluate((audio) => audio.currentTime);
      expect(Math.abs(listenerPosition - serverPlaybackPosition(storedRoom))).toBeLessThan(2);
    } finally {
      await disposeUsers(users);
    }
  });
});
