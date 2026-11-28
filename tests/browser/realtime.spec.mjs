import { expect, test, devices } from "@playwright/test";
import { readFile } from "node:fs/promises";
import {
  createFixture,
  ownerCode,
  registrationCode,
  password,
} from "../realtime-fixture.mjs";

test("real browser chat, direct messages, recovery, moderation and media", async ({
  browser,
}, testInfo) => {
  const fixture = await createFixture();
  const [alice, bob] = await Promise.all([
    browser.newContext({
      viewport: { width: 1440, height: 960 },
      ignoreHTTPSErrors: true,
      permissions: ["microphone", "camera"],
    }),
    browser.newContext({
      viewport: { width: 1440, height: 960 },
      ignoreHTTPSErrors: true,
      permissions: ["microphone", "camera"],
    }),
  ]);
  try {
    // Chromium headless has no reliable system picker. Feed a controlled screen-like
    // video track through the app's real screen capture and WebRTC negotiation path.
    await alice.addInitScript(() => {
      Object.defineProperty(navigator.mediaDevices, "getDisplayMedia", {
        value: async () => {
          const canvas = document.createElement("canvas");
          canvas.width = 640;
          canvas.height = 360;
          const context = canvas.getContext("2d");
          const paint = () => {
            context.fillStyle = "#5865f2";
            context.fillRect(0, 0, 640, 360);
            context.fillStyle = "white";
            context.font = "28px sans-serif";
            context.fillText("RaRRcord screen sharing fixture", 38, 170);
          };
          paint();
          const timer = setInterval(paint, 100);
          const stream = canvas.captureStream(10);
          const [track] = stream.getVideoTracks();
          const stop = track.stop.bind(track);
          track.stop = () => {
            clearInterval(timer);
            stop();
          };
          return stream;
        },
      });
    });
    const [owner, member] = await Promise.all([alice.newPage(), bob.newPage()]);
    owner.setDefaultTimeout(12_000);
    member.setDefaultTimeout(12_000);
    const frames = [];
    const forbiddenPolls = [];
    for (const page of [owner, member]) {
      page.on("request", (request) => {
        if (new URL(request.url()).pathname === "/api/ra/poll")
          forbiddenPolls.push(request.url());
      });
      page.on("websocket", (socket) => {
        if (new URL(socket.url()).pathname !== "/ws") return;
        for (const direction of ["framesent", "framereceived"]) {
          socket.on(direction, ({ payload }) => {
            if (typeof payload === "string")
              frames.push({ page, direction, event: JSON.parse(payload) });
          });
        }
      });
    }
    const capture = async (page, name) => {
      const path = testInfo.outputPath(name + ".png");
      await page.screenshot({ path, animations: "disabled" });
      await testInfo.attach(name, { path, contentType: "image/png" });
    };
    const status = (page, label) =>
      page.locator(".connection-status[data-state='" + label + "']");
    const composer = (page) => page.locator("textarea[aria-autocomplete=list]");
    const message = (page, text) =>
      page
        .locator("article[id^=msg-]:not([id^=msg--]) .text-body")
        .getByText(text, { exact: true });
    const send = async (page, text) => {
      await composer(page).fill(text);
      await composer(page).press("Enter");
    };
    const hasFrame = (page, direction, type) =>
      frames.some(
        (frame) =>
          frame.page === page &&
          frame.direction === direction &&
          frame.event.type === type,
      );

    async function register(page, username, code, screenshot = false) {
      await page.goto(fixture.base);
      await page
        .getByRole("link", { name: "Sign in or create account" })
        .click();
      await expect(
        page.getByRole("heading", { name: "Sign in", exact: true }),
      ).toBeVisible();
      if (screenshot) await capture(page, "01-login");
      const registration = page
        .locator("form")
        .filter({ has: page.getByRole("heading", { name: "Create account" }) });
      await registration.getByLabel("Username").fill(username);
      await registration.getByLabel("Password").fill(password);
      await registration.getByLabel("Registration code").fill(code);
      if (screenshot) await capture(page, "02-registration");
      await registration
        .getByRole("button", { name: "Create account" })
        .click();
      await page.getByRole("button", { name: "Continue", exact: true }).click();
    }

    await register(owner, "admin", ownerCode, true);
    await expect(status(owner, "Connected")).toBeVisible();
    const ownerCookies = (await alice.cookies()).map(
      (cookie) => cookie.name + "=" + cookie.value,
    );
    await register(member, "member", registrationCode);
    await expect(
      member.getByRole("heading", { name: "Approval pending" }),
    ).toBeVisible();
    const approve = await fixture.http("/api/ra/admin", {
      cookies: ownerCookies,
      input: {
        action: "account",
        target: "local:member",
        state: "approved",
        role: "member",
      },
    });
    expect(approve.status).toBe(200);
    await member.getByRole("button", { name: "Check status" }).click();
    await member.getByRole("button", { name: "Continue", exact: true }).click();
    await expect(status(member, "Connected")).toBeVisible();
    await expect(composer(member)).toHaveAccessibleName("Message General");
    await capture(owner, "03-main-desktop");

    await composer(owner).fill("Hello from the gateway");
    await expect(member.getByText("admin is typing…")).toBeVisible();
    await capture(member, "04-typing");
    await composer(owner).press("Enter");
    await expect(message(member, "Hello from the gateway")).toBeVisible();
    await expect
      .poll(() => hasFrame(owner, "framesent", "message.create"))
      .toBe(true);
    await expect
      .poll(() => hasFrame(member, "framereceived", "message.created"))
      .toBe(true);
    await capture(member, "05-chat");

    const ownRow = owner
      .locator("article")
      .filter({ hasText: "Hello from the gateway" });
    const remoteRow = member
      .locator("article")
      .filter({ hasText: "Hello from the gateway" });
    await remoteRow.hover();
    await remoteRow.getByRole("button", { name: "Add reaction" }).click();
    const picker = member.getByRole("dialog", { name: "Add reaction" });
    await picker
      .getByRole("button", { name: /grinning happy smile/i })
      .first()
      .click();
    await expect(ownRow.locator(".reaction-row button")).toBeVisible();
    await capture(owner, "06-reactions");
    await remoteRow.locator(".reaction-row button").click();
    await expect(ownRow.locator(".reaction-row button")).toHaveCount(0);

    await ownRow.hover();
    await ownRow.getByRole("button", { name: "Edit", exact: true }).click();
    await expect(composer(owner)).toHaveValue("Hello from the gateway");
    await capture(owner, "07-editing");
    await send(owner, "Edited through WebSocket");
    await expect(message(member, "Edited through WebSocket")).toBeVisible();

    const uploaded = Buffer.from(
      "RaRRcord downloadable attachment fixture\n".repeat(340),
    );
    await owner.locator("input[type=file][multiple]").setInputFiles({
      name: "notes.txt",
      mimeType: "text/plain",
      buffer: uploaded,
    });
    await owner.getByRole("button", { name: "Send message" }).click();
    const file = member.getByRole("link", { name: "notes.txt" });
    await expect(file).toBeVisible();
    const [download] = await Promise.all([
      member.waitForEvent("download"),
      file.click(),
    ]);
    expect(await readFile(await download.path())).toEqual(uploaded);
    const thumbnail = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/O7sAAAAASUVORK5CYII=",
      "base64",
    );
    await owner.locator("input[type=file][multiple]").setInputFiles({
      name: "preview.png",
      mimeType: "image/png",
      buffer: thumbnail,
    });
    await owner.getByRole("button", { name: "Send message" }).click();
    await member.getByRole("button", { name: "Open preview.png" }).click();
    await expect(
      member.getByRole("dialog", { name: "preview.png" }),
    ).toBeVisible();
    await capture(member, "08-attachment-preview");
    await member.getByRole("button", { name: "Close dialog" }).click();

    await owner.getByRole("button", { name: /^Direct messages/ }).click();
    await owner
      .getByRole("button", { name: "Message member (@member)" })
      .click();
    await send(owner, "A private direct message");
    await member
      .getByRole("button", { name: "admin, 1 unread", exact: true })
      .first()
      .click();
    await expect(message(member, "A private direct message")).toBeVisible();
    await expect(
      member.getByRole("button", { name: /^Direct messages$/ }),
    ).toBeVisible();
    await capture(member, "09-direct-messages");

    for (const page of [owner, member]) {
      await page
        .getByRole("button", { name: /^Community(?:, unread messages)?$/ })
        .click();
      await page
        .getByRole("button", { name: "Development", exact: true })
        .click();
      await expect(composer(page)).toHaveAccessibleName("Message Development");
    }
    await expect(member.locator('[title="Online"]').first()).toBeVisible();
    await bob.setOffline(true);
    await expect(status(member, "Disconnected")).toBeVisible();
    await capture(member, "10-disconnected");
    await send(member, "Sent while offline");
    await send(owner, "Missed while offline");
    await expect(
      member.locator(".pending-message").getByText("Sent while offline"),
    ).toBeVisible();
    await bob.setOffline(false);
    await expect(status(member, "Connected")).toBeVisible();
    await expect(message(member, "Missed while offline")).toBeVisible();
    await expect(message(owner, "Sent while offline")).toBeVisible();
    await fixture.stop();
    await expect(status(owner, "Reconnecting")).toBeVisible();
    await capture(owner, "11-reconnecting");
    await fixture.start();
    await expect(status(owner, "Connected")).toBeVisible();
    await expect(status(member, "Connected")).toBeVisible();
    await send(owner, "After restart");
    await expect(message(member, "After restart")).toBeVisible();

    await owner
      .getByRole("button", { name: "General Voice", exact: true })
      .click();
    await expect(
      owner.locator('.stage .call-button[aria-label="Mute microphone"]'),
    ).toBeVisible();
    await member.getByRole("button", { name: /^General Voice/ }).click();
    await expect(
      member.locator('.stage .call-button[aria-label="Mute microphone"]'),
    ).toBeVisible();
    await expect
      .poll(() => frames.some((frame) => frame.event.type === "rtc.offer"))
      .toBe(true);
    await expect
      .poll(() => frames.some((frame) => frame.event.type === "rtc.answer"))
      .toBe(true);
    await capture(member, "12-voice");
    await owner
      .getByRole("button", { name: "Share your screen" })
      .last()
      .click();
    await expect(
      owner.getByRole("button", { name: "Stop sharing your screen" }).last(),
    ).toBeVisible();
    await expect(
      member.getByText("admin’s screen", { exact: true }),
    ).toBeVisible();
    await capture(member, "13-screen-share");
    await member
      .getByRole("button", { name: "Connection diagnostics" })
      .click();
    await member.getByRole("button", { name: "Check connection" }).click();
    await expect(member.getByText("Server event loop P95")).toBeVisible();
    await capture(member, "14-diagnostics");
    await member.getByRole("button", { name: "Close dialog" }).click();
    await member.getByRole("button", { name: "Leave call" }).click();
    await owner.getByRole("button", { name: "Leave call" }).click();

    await owner.getByRole("button", { name: "General", exact: true }).click();
    const edited = owner
      .locator("article")
      .filter({ hasText: "Edited through WebSocket" });
    await edited.hover();
    await edited.getByRole("button", { name: "More actions" }).click();
    await owner.getByRole("menuitem", { name: "Delete message" }).click();
    await owner
      .getByRole("dialog", { name: "Delete message" })
      .getByRole("button", { name: "Delete message" })
      .click();
    await member.getByRole("button", { name: "General", exact: true }).click();
    await expect(message(member, "Edited through WebSocket")).toHaveCount(0);
    await owner.getByRole("button", { name: "Administration" }).click();
    await expect(
      owner.getByRole("dialog", { name: "Administration" }),
    ).toBeVisible();
    await capture(owner, "15-administration");
    await owner.getByRole("button", { name: "Close dialog" }).click();
    const memberMenu = owner
      .locator(".members-pane details.member")
      .filter({ hasText: "@member" });
    await memberMenu.locator("summary").click();
    await memberMenu
      .getByRole("button", { name: "Moderate", exact: true })
      .click();
    await expect(
      owner.getByRole("dialog", { name: "Moderate member" }),
    ).toBeVisible();
    await capture(owner, "16-moderation");
    await owner.getByRole("button", { name: "Close dialog" }).click();
    const timedOut = await fixture.http("/api/ra/moderate", {
      cookies: ownerCookies,
      input: {
        action: "timeout",
        target: "local:member",
        server: "community",
        duration: 60000,
      },
    });
    expect(timedOut.status).toBe(200);
    await expect(composer(member)).toBeDisabled();

    const mobile = await browser.newContext({
      ...devices["Pixel 7"],
      ignoreHTTPSErrors: true,
      storageState: await alice.storageState(),
    });
    try {
      const screen = await mobile.newPage();
      await screen.goto(fixture.base);
      await expect(status(screen, "Connected")).toBeVisible();
      await expect(composer(screen)).toHaveAccessibleName("Message General");
      await capture(screen, "17-mobile");
    } finally {
      await mobile.close();
    }
    await fixture.http("/api/ra/logout", {
      cookies: (await bob.cookies()).map(
        (cookie) => cookie.name + "=" + cookie.value,
      ),
      input: {},
    });
    await expect(
      member.getByText(
        /Continue to your RaRRcord session|Sign in or create account/,
      ),
    ).toBeVisible();
    await member.goto(fixture.base + "/signin-with-chatgpt");
    const signIn = member.locator("form").filter({
      has: member.getByRole("heading", { name: "Sign in", exact: true }),
    });
    await signIn.getByLabel("Username").fill("admin");
    await signIn.getByLabel("Password").fill(password);
    await signIn.getByRole("button", { name: "Sign in", exact: true }).click();
    await member.getByRole("button", { name: "Continue", exact: true }).click();
    await expect(status(member, "Connected")).toBeVisible();
    await expect(
      member.getByRole("button", { name: "Administration" }),
    ).toBeVisible();
    expect(forbiddenPolls).toEqual([]);
  } finally {
    await alice.close();
    await bob.close();
    await fixture.close();
  }
});
