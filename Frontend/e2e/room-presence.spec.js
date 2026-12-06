import { expect, test } from "@playwright/test";
import {
  addPlayableTrack,
  createAuthenticatedUser,
  createRoom,
  joinRoom,
  openRoom,
  readRoom,
  waitForTrack
} from "./helpers/jamify.js";

const createSession = async (browser, role) => {
  const session = await createAuthenticatedUser(role);
  session.context = await browser.newContext({ storageState: session.storageState });
  session.page = await session.context.newPage();
  return session;
};

const disposeSessions = async (...sessions) => {
  await Promise.allSettled(
    sessions.flatMap((session) => [
      session.context?.close(),
      session.api?.dispose()
    ])
  );
};

test.describe("room membership and presence", () => {
  test("host disconnect hands over control without interrupting listener playback", async ({
    browser
  }) => {
    const host = await createSession(browser, "presence-host");
    const firstListener = await createSession(browser, "presence-first");
    const secondListener = await createSession(browser, "presence-second");

    try {
      const room = await createRoom(host, `M1 handover ${Date.now()}`);
      await joinRoom(firstListener, room._id);
      await joinRoom(secondListener, room._id);

      await Promise.all([
        openRoom(host, room),
        openRoom(firstListener, room),
        openRoom(secondListener, room)
      ]);

      const { track } = await addPlayableTrack(host, room._id);
      await Promise.all([
        waitForTrack(host.page, track),
        waitForTrack(firstListener.page, track),
        waitForTrack(secondListener.page, track)
      ]);

      await expect
        .poll(() =>
          firstListener.page.locator("audio").evaluate((audio) => audio.paused)
        )
        .toBe(false);

      // Closing the host's browser simulates a lost connection, not an
      // intentional Leave. The grace worker should transfer the host role.
      await host.context.close();

      await expect
        .poll(async () => {
          const currentRoom = await readRoom(firstListener, room._id);
          return String(currentRoom.host);
        }, { timeout: 20_000 })
        .toBe(String(firstListener.user._id));

      const afterHandover = await readRoom(firstListener, room._id);
      expect(afterHandover.members).toHaveLength(2);
      expect(afterHandover.currentTrack.providerTrackId).toBe(track.providerTrackId);
      expect(afterHandover.isPlaying).toBe(true);

      // Playback belongs to each listener's audio element, not the host tab.
      await expect
        .poll(() =>
          firstListener.page.locator("audio").evaluate((audio) => audio.paused)
        )
        .toBe(false);

      await expect(
        firstListener.page.getByRole("button", { name: "Pause playback" })
      ).toBeEnabled();
      await firstListener.page
        .getByRole("button", { name: "Pause playback" })
        .click();

      await expect.poll(async () => (await readRoom(firstListener, room._id)).isPlaying)
        .toBe(false);
    } finally {
      await disposeSessions(host, firstListener, secondListener);
    }
  });

  test("refresh reconnects within the grace period without removing membership", async ({
    browser
  }) => {
    const host = await createSession(browser, "refresh-host");
    const listener = await createSession(browser, "refresh-listener");

    try {
      const room = await createRoom(host, `M1 refresh ${Date.now()}`);
      await joinRoom(listener, room._id);
      await Promise.all([openRoom(host, room), openRoom(listener, room)]);

      await listener.page.reload();
      await expect(listener.page.getByText(room.name, { exact: true })).toBeVisible();

      // Wait longer than the test grace window: the reconnect must have
      // cancelled the old deadline rather than merely delaying cleanup.
      await listener.page.waitForTimeout(2_000);

      const storedRoom = await readRoom(host, room._id);
      expect(storedRoom.members.map((member) => String(member.id)))
        .toContain(String(listener.user._id));
    } finally {
      await disposeSessions(host, listener);
    }
  });

  test("explicit Leave removes the member immediately and names them in the toast", async ({
    browser
  }) => {
    const host = await createSession(browser, "leave-host");
    const listener = await createSession(browser, "leave-listener");

    try {
      const room = await createRoom(host, `M1 explicit leave ${Date.now()}`);
      await joinRoom(listener, room._id);
      await Promise.all([openRoom(host, room), openRoom(listener, room)]);

      await listener.page.getByRole("button", { name: "Leave room" }).click();
      await expect(listener.page).toHaveURL(/discover$/);
      await expect(host.page.getByRole("status")).toContainText(
        `${listener.user.username} left the room`
      );

      const storedRoom = await readRoom(host, room._id);
      expect(storedRoom.members.map((member) => String(member.id)))
        .toEqual([String(host.user._id)]);
    } finally {
      await disposeSessions(host, listener);
    }
  });

  test("explicit host Leave transfers the host role to the longest-present member", async ({
    browser
  }) => {
    const host = await createSession(browser, "explicit-host");
    const firstListener = await createSession(browser, "explicit-first");
    const secondListener = await createSession(browser, "explicit-second");

    try {
      const room = await createRoom(host, `M1 explicit host leave ${Date.now()}`);
      await joinRoom(firstListener, room._id);
      // Ensure joinedAt ordering is unambiguous, even on fast local MongoDB.
      await new Promise((resolve) => setTimeout(resolve, 25));
      await joinRoom(secondListener, room._id);

      await Promise.all([
        openRoom(host, room),
        openRoom(firstListener, room),
        openRoom(secondListener, room)
      ]);

      // Keep a real track active while the host intentionally leaves. This
      // verifies promotion changes permissions without resetting playback.
      const { track } = await addPlayableTrack(host, room._id);
      await Promise.all([
        waitForTrack(firstListener.page, track),
        waitForTrack(secondListener.page, track)
      ]);

      await host.page.getByRole("button", { name: "Leave room" }).click();
      await expect(host.page).toHaveURL(/discover$/);

      await expect.poll(async () => {
        const updatedRoom = await readRoom(firstListener, room._id);
        return String(updatedRoom.host);
      }).toBe(String(firstListener.user._id));

      await expect(
        firstListener.page.getByRole("button", { name: "Pause playback" })
      ).toBeEnabled();
      await expect.poll(() =>
        firstListener.page.locator("audio").evaluate((audio) => audio.paused)
      ).toBe(false);

      // The promoted host can control the same track; only the role changes.
      await firstListener.page
        .getByRole("button", { name: "Pause playback" })
        .click();
      await expect.poll(async () =>
        (await readRoom(firstListener, room._id)).isPlaying
      ).toBe(false);
      expect((await readRoom(firstListener, room._id)).currentTrack.providerTrackId)
        .toBe(track.providerTrackId);
    } finally {
      await disposeSessions(host, firstListener, secondListener);
    }
  });

  test("the final disconnected member causes the empty room to be deleted", async ({
    browser
  }) => {
    const host = await createSession(browser, "last-member");

    try {
      const room = await createRoom(host, `M1 empty room ${Date.now()}`);
      await openRoom(host, room);
      await host.context.close();

      await expect
        .poll(async () => {
          const response = await host.api.get(`/rooms/${room._id}`);
          return response.status();
        }, { timeout: 20_000 })
        .toBe(404);
    } finally {
      await disposeSessions(host);
    }
  });
});
