import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { mentionsUser } from "../lib/chat-mentions.ts";

const username = "rarrbot";
const ollama = "http://127.0.0.1:11434";
const unavailable = "I couldn't get a response from the model. Please try mentioning me again.";
const sessionDenied = "Your RaRRcord session does not have access.";

class RaError extends Error {
  constructor(route, status, detail) {
    super(`RaRRcord ${route} returned HTTP ${status}.`);
    this.status = status;
    this.detail = detail;
  }
}

export function botConfig(env) {
  const url = new URL(env.RARRBOT_URL || "https://rarrcord.api1.ca");
  if (url.protocol !== "https:" || url.username || url.password || url.href !== url.origin + "/") {
    throw new Error("Set RARRBOT_URL to the RaRRcord HTTPS origin.");
  }
  const key = env.GEMINI_API_KEY?.trim();
  const provider = env.RARRBOT_PROVIDER || (key ? "gemini" : "ollama");
  if (!["gemini", "ollama"].includes(provider)) {
    throw new Error("Set RARRBOT_PROVIDER to gemini or ollama.");
  }
  const model = env.RARRBOT_MODEL?.trim() || (provider === "gemini" ? "gemini-3.5-flash-lite" : "");
  if (provider === "gemini" && (!key || !/^[a-z0-9][a-z0-9.-]*$/i.test(model))) {
    throw new Error("Set GEMINI_API_KEY and use a Gemini model ID for RARRBOT_MODEL.");
  }
  if (provider === "ollama" && (!model || /(?:[:-]cloud)(?:$|:)/i.test(model))) {
    throw new Error("Set RARRBOT_MODEL to an installed local model from ollama list.");
  }
  const password = env.RARRBOT_PASSWORD;
  if (!password || password.length < 12 || password.length > 128) {
    throw new Error("Set RARRBOT_PASSWORD to the dedicated rarrbot account password.");
  }
  return { origin: url.origin, model, password, provider, key };
}

export function createBot({ origin, password, model, provider, key }, fetcher = fetch) {
  let cookies = "";
  let cursor = "latest";
  let pending;

  async function api(route, { query, body } = {}) {
    const url = new URL("/api/ra/" + route, origin);
    url.search = new URLSearchParams(query).toString();
    const response = await fetcher(url, {
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
      headers: body ? { cookie: cookies, origin, "content-type": "application/json" } : { cookie: cookies },
      method: body ? "POST" : "GET",
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) throw new RaError(route, response.status, data?.error);
    if (!data || typeof data !== "object") throw new Error(`Invalid RaRRcord ${route} response.`);
    return { response, data };
  }

  function readCookie(response, name) {
    for (const header of response.headers.getSetCookie()) {
      const cookie = header.split(";", 1)[0];
      if (cookie.startsWith(name + "=") && /^[a-f0-9]{64}$/.test(cookie.slice(name.length + 1))) {
        return cookie;
      }
    }
    throw new Error("RaRRcord did not issue the bot session cookie.");
  }

  async function signIn() {
    const login = await fetcher(new URL("/signin-with-chatgpt", origin), {
      method: "POST",
      headers: { origin },
      body: new URLSearchParams({ action: "login", username, password }),
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
    await login.body?.cancel();
    if (login.status !== 303) {
      throw new RaError("sign-in", login.status);
    }
    cookies = readCookie(login, "__Host-rarr-local");
    const { response, data } = await api("enroll", { body: {} });
    if (!data.active || data.user?.username !== username || data.user.role !== "member") {
      throw new Error("RaRRcord requires an approved rarrbot account with the member role.");
    }
    cookies += "; " + readCookie(response, "__Host-rarr");
  }

  async function ask(message) {
    if (/^\s*@rarrbot[\s,:.!?]*$/iu.test(message.body)) {
      return "What would you like me to help with?";
    }
    const messages = [{
      role: "system",
      content: "You are rarrbot, a text assistant in RaRRcord. Answer the user's request in chat. You cannot execute commands or take external actions.",
    }];
    if (message.replyPreview?.body) {
      messages.push({
        role: "user",
        content: "Quoted message for context:\n" + message.replyPreview.body,
      });
    }
    messages.push({ role: "user", content: message.body });
    try {
      const gemini = provider === "gemini";
      const url = gemini
        ? `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`
        : ollama + "/api/chat";
      const headers = { "content-type": "application/json" };
      if (gemini) headers["x-goog-api-key"] = key;
      const payload = gemini ? {
        systemInstruction: { parts: [{ text: messages[0].content }] },
        contents: [{ role: "user", parts: messages.slice(1).map(({ content: text }) => ({ text })) }],
        generationConfig: { maxOutputTokens: 4096 },
      } : { model, messages, stream: false, options: { num_predict: 4096 } };
      const response = await fetcher(url, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        redirect: "error",
        signal: AbortSignal.timeout(180_000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error("HTTP " + response.status);
      }
      const data = await response.json();
      const answer = gemini
        ? data.candidates?.[0]?.content?.parts?.filter(part => !part.thought).map(part => part.text).join("")
        : data.message?.content;
      const text = answer?.trim().replace(/(?<![\p{L}\p{N}_@/])@(everyone)(?![\p{L}\p{N}_@]|[.-][a-z0-9_])/giu, "@\u200b$1");
      if (!text) throw new Error("Empty text reply");
      return text.length <= 8000 ? text : text.slice(0, 7980).replace(/[\uD800-\uDBFF]$/u, "") + "\n\n[Reply truncated]";
    } catch (error) {
      console.error(`[rarrbot] ${provider} generation failed.`, /^HTTP \d{3}$/.test(error.message) ? error.message : "");
      return unavailable;
    }
  }

  function replyId(notice) {
    const hash = createHash("sha256").update(`rarrbot:${notice.channel}:${notice.id}`).digest("hex");
    return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
  }

  async function handle(notice) {
    if (!notice.mentioned) return;
    try {
      if (pending?.reply !== notice.id) {
        const { data } = await api("history", { query: { channel: notice.channel, around: notice.id } });
        const message = data.messages.find(row => row.id === notice.id);
        // RaRRcord's notices also count @everyone. Only a direct bot mention should prompt Ollama.
        if (!message || message.deleted || message.username === username ||
          !mentionsUser(message.body.replace(/@everyone/giu, "@xxxxxxxx"), username)) return;
        pending = { channel: notice.channel, reply: notice.id, clientMessageId: replyId(notice), text: await ask(message) };
      }
      await api("message", { body: pending });
      pending = undefined;
    } catch (error) {
      // The original may have been deleted or the account may have lost access while generating.
      if (!(error instanceof RaError) || error.detail === sessionDenied ||
        ![403, 404, 409].includes(error.status)) throw error;
      pending = undefined;
    }
  }

  async function poll() {
    const { data } = await api("poll", { query: { notices: cursor } });
    if (cursor !== "latest") {
      for (const notice of data.notices) {
        await handle(notice);
        cursor = notice.id;
      }
    }
    cursor = data.noticeCursor;
  }

  return {
    signIn,
    async poll() {
      try {
        return await poll();
      } catch (error) {
        if (!(error instanceof RaError) || (error.status !== 401 && error.detail !== sessionDenied)) throw error;
        await signIn();
        return poll();
      }
    },
  };
}

async function main() {
  const config = botConfig(process.env);
  const bot = createBot(config);
  await bot.signIn();
  await bot.poll();
  console.log(`[rarrbot] Listening for new @rarrbot mentions using ${config.provider}. Press Ctrl+C to stop.`);
  while (true) {
    try {
      await bot.poll();
      await delay(3000);
    } catch (error) {
      if (error instanceof RaError && error.status < 500 && error.status !== 429) throw error;
      console.error("[rarrbot] RaRRcord request failed. Retrying in 15 seconds.");
      await delay(15_000);
    }
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(error => {
    console.error("[rarrbot]", error.message);
    process.exitCode = 1;
  });
}
