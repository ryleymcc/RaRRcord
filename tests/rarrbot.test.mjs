import assert from "node:assert/strict";
import { test } from "node:test";
import { botConfig, createBot } from "../scripts/rarrbot.mjs";

const origin = "https://chat.example";
const password = "test password, not a secret";
const key = "test-api-key";
const localCookie = "__Host-rarr-local=" + "a".repeat(64);
const appCookie = "__Host-rarr=" + "b".repeat(64);

for (const provider of ["gemini", "ollama"]) {
  test(`${provider} replies only to new direct mentions and retries the same send`, async () => {
    const bodies = [
      "@everyone", "Try `@rarrbot` in chat", "@rarrbot_example",
      "@rarrbot", "@RARRBOT Summarize this", "@rarrbot own reply",
    ];
    const history = [];
    const sends = [];
    let generated = 0;
    let expired = true;
    let logins = 0;
    const config = botConfig({
      RARRBOT_URL: origin,
      RARRBOT_PASSWORD: password,
      RARRBOT_PROVIDER: provider,
      RARRBOT_MODEL: provider === "ollama" ? "local:latest" : undefined,
      GEMINI_API_KEY: provider === "gemini" ? key : undefined,
    });
    const bot = createBot(config, async (input, options) => {
      const url = new URL(input);
      if (url.origin !== origin) {
        generated++;
        const body = JSON.parse(options.body);
        assert.equal(options.headers.cookie, undefined);
        assert.equal(options.redirect, "error");
        if (provider === "gemini") {
          assert.equal(url.href, "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent");
          assert.equal(options.headers["x-goog-api-key"], key);
          assert.deepEqual(body.contents[0].parts.map(part => part.text), [
            "Quoted message for context:\nExample text", bodies[4],
          ]);
          return Response.json({ candidates: [{ content: { parts: [
            { text: "private reasoning", thought: true }, { text: "Summary" },
          ] } }] });
        }
        assert.equal(url.href, "http://127.0.0.1:11434/api/chat");
        assert.equal(options.headers["x-goog-api-key"], undefined);
        assert.equal(body.model, "local:latest");
        assert.equal(body.stream, false);
        assert.equal(body.messages.at(-1).content, bodies[4]);
        return Response.json({ message: { content: "Summary" } });
      }

      assert.equal(options.headers["x-goog-api-key"], undefined);
      if (url.pathname === "/signin-with-chatgpt") {
        logins++;
        assert.equal(options.headers.origin, origin);
        assert.equal(options.body.get("username"), "rarrbot");
        assert.equal(options.body.get("password"), password);
        const headers = new Headers({ "set-cookie": localCookie + "; Secure; HttpOnly" });
        headers.append("set-cookie", "__Host-rarr=; Max-Age=0");
        return new Response(null, { status: 303, headers });
      }
      if (url.pathname.endsWith("/enroll")) {
        assert.equal(options.headers.cookie, localCookie);
        return Response.json({ active: true, user: { username: "rarrbot", role: "member" } }, {
          headers: { "set-cookie": appCookie + "; Secure; HttpOnly" },
        });
      }
      assert.equal(options.headers.cookie, localCookie + "; " + appCookie);
      if (url.pathname.endsWith("/poll")) {
        const after = url.searchParams.get("notices");
        if (after === "latest") return Response.json({ noticeCursor: 10 });
        const notices = bodies.map((_, index) => ({
          id: index + 11, channel: "general", mentioned: true,
        })).filter(notice => notice.id > Number(after));
        return Response.json({ notices, noticeCursor: 17 });
      }
      if (url.pathname.endsWith("/history")) {
        const id = Number(url.searchParams.get("around"));
        history.push(id);
        return Response.json({ messages: [{
          id, body: bodies[id - 11], username: id === 16 ? "rarrbot" : "alice",
          replyPreview: id === 15 ? { body: "Example text" } : null,
        }] });
      }
      assert.equal(url.pathname, "/api/ra/message");
      const body = JSON.parse(options.body);
      sends.push(body);
      if (body.reply === 15 && expired) {
        expired = false;
        return Response.json({ error: "Your RaRRcord session does not have access." }, { status: 403 });
      }
      return Response.json({ id: 100 });
    });

    await bot.signIn();
    await bot.poll();
    assert.deepEqual(history, []);
    await bot.poll();
    await bot.poll();

    assert.equal(logins, 2);
    assert.equal(generated, 1);
    assert.deepEqual(history, [11, 12, 13, 14, 15, 16]);
    assert.equal(sends[0].text, "What would you like me to help with?");
    assert.deepEqual(sends[1], sends[2]);
    assert.equal(sends[2].text, "Summary");
    assert.equal(sends[2].channel, "general");
    assert.match(sends[2].clientMessageId, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
  });
}

test("AI Studio keys select Gemini, and RaRRcord credentials require HTTPS", () => {
  assert.equal(botConfig({ GEMINI_API_KEY: key, RARRBOT_PASSWORD: password }).provider, "gemini");
  assert.throws(
    () => botConfig({ RARRBOT_URL: "http://chat.example", GEMINI_API_KEY: key, RARRBOT_PASSWORD: password }),
    /HTTPS/,
  );
});
