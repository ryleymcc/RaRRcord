import { expect, test } from "@playwright/test";
import { randomBytes, createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { createFixture } from "../realtime-fixture.mjs";
import { SocketClient } from "../realtime-socket.mjs";

test("refresh resumes missing chunks, retries both a lost request and 429, and handles 413", async ({
  browser,
}, testInfo) => {
  const fixture = await createFixture({ users: ["admin", "alice", "bob"] });
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const settings = await fixture.as("admin", "upload/admin", {
      chunkSize: 1024 ** 2,
      minFree: 0,
    });
    expect(settings.status, settings.body.toString()).toBe(200);
    await context.addCookies(
      fixture.cookieJar.get("alice").map((cookie) => {
        const [name, value] = cookie.split("=");
        return { name, value, url: fixture.base, secure: true, httpOnly: true };
      }),
    );
    let page = await context.newPage();
    const file = testInfo.outputPath("resume.bin");
    const source = randomBytes(3 * 1024 ** 2 + 5);
    await writeFile(file, source);
    const completed = [];
    const attempts = [];
    const chunkRoute = "**/api/ra/upload/*/chunks/*";
    const select = async () => {
      await page.locator("input[type=file][multiple]").setInputFiles(file);
      await page.getByRole("button", { name: "Send message" }).click();
    };
    await page.goto(fixture.base);
    await expect(
      page.locator("textarea[aria-autocomplete=list]"),
    ).toBeVisible();
    await page.route(chunkRoute, async (route) => {
      const index = Number(route.request().url().split("/").at(-1));
      if (index !== 0) return route.abort("internetdisconnected");
      const response = await route.fetch();
      await route.fulfill({ response });
      completed.push(index);
    });
    await select();
    await expect.poll(() => completed).toEqual([0]);
    await expect(page.getByText("Reconnecting", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Pause", exact: true }).click();
    await expect(
      page.getByRole("button", { name: "Resume", exact: true }),
    ).toBeVisible();

    // Replace the page while preserving browser storage, as a refresh would.
    await page.close();
    await fixture.stop();
    await fixture.start();
    page = await context.newPage();
    await page.goto(fixture.base);
    await expect(
      page.getByText("Reselect to resume resume.bin."),
    ).toBeVisible();
    await page.route(chunkRoute, async (route) => {
      const index = Number(route.request().url().split("/").at(-1));
      attempts.push(index);
      if (index === 1 && attempts.filter((value) => value === 1).length === 1)
        return route.abort("connectionreset");
      if (index === 2 && attempts.filter((value) => value === 2).length === 1)
        return route.fulfill({
          status: 429,
          headers: { "retry-after": "1" },
          json: { error: "Try again." },
        });
      await route.continue();
    });
    await select();
    const link = page.getByRole("link", { name: "resume.bin" });
    await expect(link).toBeVisible();
    expect(attempts).not.toContain(0);
    expect(attempts.filter((index) => index === 1)).toHaveLength(2);
    expect(attempts.filter((index) => index === 2)).toHaveLength(2);
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      link.click(),
    ]);
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(await download.path()))
      hash.update(chunk);
    expect(hash.digest("hex")).toBe(
      createHash("sha256").update(source).digest("hex"),
    );

    await page.unroute(chunkRoute);
    await page.route(chunkRoute, (route) =>
      route.fulfill({ status: 413, body: "proxy rejection" }),
    );
    await page.locator("input[type=file][multiple]").setInputFiles({
      name: "blocked.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("sample"),
    });
    await page.getByRole("button", { name: "Send message" }).click();
    await expect(page.getByText(/The proxy rejected this chunk/)).toBeVisible();
    await expect(page.getByRole("link", { name: "blocked.txt" })).toHaveCount(
      0,
    );
    await page
      .getByRole("button", { name: "Remove blocked.txt", exact: true })
      .click();
    await expect(page.getByText("blocked.txt", { exact: true })).toHaveCount(0);
    expect((await fixture.as("admin", "upload/admin")).json.incomplete).toBe(0);

    await page.unroute(chunkRoute);
    const inflight = new Set();
    let release = () => {};
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    await page.route(chunkRoute, async (route) => {
      inflight.add(route.request().url().split("/").at(-3));
      await gate;
      await route.continue();
    });
    try {
      await page
        .locator("input[type=file][multiple]")
        .setInputFiles(
          ["first.txt", "second.txt", "queued.txt"].map((name) => ({
            name,
            mimeType: "text/plain",
            buffer: Buffer.from(name),
          })),
        );
      await page.getByRole("button", { name: "Send message" }).click();
      await expect.poll(() => inflight.size).toBe(2);
      await page
        .getByRole("button", { name: "Remove queued.txt", exact: true })
        .click();
    } finally {
      release();
    }
    await expect(page.getByRole("link", { name: "first.txt" })).toBeVisible();
    await expect(page.getByRole("link", { name: "second.txt" })).toBeVisible();
    await expect(page.getByText("queued.txt", { exact: true })).toHaveCount(0);
    expect(inflight.size).toBe(2);
  } finally {
    await context.close();
    await fixture.close();
  }
});

test("chat acknowledgements and WebRTC frames continue during a large attachment upload", async ({
  browser,
}, testInfo) => {
  const fixture = await createFixture({ users: ["admin", "alice", "bob"] });
  const contexts = [];
  const socket = new SocketClient(fixture.base, fixture.cookieJar.get("admin"));
  try {
    expect(
      (
        await fixture.as("admin", "upload/admin", {
          chunkSize: 4 * 1024 ** 2,
          concurrency: 2,
          minFree: 0,
        })
      ).status,
    ).toBe(200);
    const pages = await Promise.all(
      ["alice", "bob"].map(async (username) => {
        const context = await browser.newContext({
          ignoreHTTPSErrors: true,
          permissions: ["microphone"],
        });
        contexts.push(context);
        await context.addCookies(
          fixture.cookieJar.get(username).map((cookie) => {
            const [name, value] = cookie.split("=");
            return {
              name,
              value,
              url: fixture.base,
              secure: true,
              httpOnly: true,
            };
          }),
        );
        if (username === "alice")
          await context.addInitScript(() => {
            if (!navigator.mediaDevices) return;
            Object.defineProperty(navigator.mediaDevices, "getDisplayMedia", {
              value: async () => {
                const canvas = document.createElement("canvas");
                canvas.width = 640;
                canvas.height = 360;
                const context = canvas.getContext("2d");
                let paint = 0;
                const timer = setInterval(() => {
                  context.fillStyle = paint++ % 2 ? "#283c70" : "#724125";
                  context.fillRect(0, 0, 640, 360);
                }, 33);
                const stream = canvas.captureStream(30);
                setTimeout(() => clearInterval(timer), 60000);
                return stream;
              },
            });
          });
        const page = await context.newPage();
        page.setDefaultTimeout(12000);
        await page.goto(fixture.base);
        await expect(
          page.locator('.connection-status[data-state="Connected"]'),
        ).toBeVisible();
        await page.getByRole("button", { name: /^Gaming/ }).click();
        await expect(
          page.locator('.stage .call-button[aria-label="Mute microphone"]'),
        ).toBeVisible();
        return page;
      }),
    );
    const [uploader, viewer] = pages;
    await uploader
      .getByRole("button", { name: "Share your screen" })
      .last()
      .click();
    await expect(
      viewer.getByText("alice’s screen", { exact: true }),
    ).toBeVisible();
    const video = viewer.locator(".stage video").first();
    const frameCount = () =>
      video.evaluate(
        (element) => element.getVideoPlaybackQuality().totalVideoFrames,
      );
    await expect.poll(frameCount).toBeGreaterThan(0);
    await uploader
      .getByRole("button", { name: "General", exact: true })
      .click();
    await socket.connect({
      subscriptions: [{ channel: "general", cursor: 0 }],
    });
    const sample = async (label) => {
      const first = await frameCount();
      const started = performance.now();
      const timings = [];
      for (let index = 0; index < 6; index++) {
        const now = performance.now();
        const event = await socket.ask(
          "message.create",
          {
            channel: "general",
            clientMessageId: crypto.randomUUID(),
            text: label + " " + index,
          },
          "message.ack",
        );
        expect(event.type).toBe("message.ack");
        timings.push(performance.now() - now);
        await delay(200);
      }
      const fps =
        (((await frameCount()) - first) * 1000) / (performance.now() - started);
      expect(fps).toBeGreaterThan(0);
      return { framesPerSecond: fps, chatAckP95Ms: Math.max(...timings) };
    };
    const idle = await sample("Idle");
    const id = "da770001" + randomBytes(28).toString("hex");
    const chunk = Buffer.alloc(4 * 1024 ** 2, 17);
    const count = 30;
    const init = await fixture.as("alice", "upload/init", {
      id,
      channel: "general",
      name: "concurrent.bin",
      size: count * chunk.length,
    });
    expect(init.status).toBe(201);
    const headers = {
      "content-type": "application/octet-stream",
      "x-chunk-sha256": createHash("sha256").update(chunk).digest("hex"),
    };
    let next = 0;
    const transfer = async () => {
      while (next < count) {
        const index = next++;
        const result = await fixture.http(
          "/api/ra/upload/" + id + "/chunks/" + index,
          {
            cookies: fixture.cookieJar.get("alice"),
            method: "PUT",
            headers,
            input: chunk,
          },
        );
        expect(result.status, result.body.toString()).toBe(200);
        await delay(170);
      }
    };
    const [active] = await Promise.all([
      sample("Uploading").then((result) => {
        expect(next).toBeLessThan(count);
        return result;
      }),
      transfer(),
      transfer(),
    ]);
    let done;
    for (let attempt = 0; attempt < 100; attempt++) {
      done = await fixture.as("alice", "upload/" + id + "/complete", {});
      if (done.status !== 202) break;
      await delay(100);
    }
    expect(done.status, done.body.toString()).toBe(200);
    await testInfo.attach("upload-chat-webrtc.json", {
      body: JSON.stringify({ idle, active }, null, 2),
      contentType: "application/json",
    });
    console.log("Upload chat/WebRTC sample", JSON.stringify({ idle, active }));
  } finally {
    socket.close();
    await Promise.all(contexts.map((context) => context.close()));
    await fixture.close();
  }
});
