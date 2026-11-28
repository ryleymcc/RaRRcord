import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { randomBytes, createHash } from "node:crypto";
import {
  mkdtemp,
  cp,
  mkdir,
  readFile,
  writeFile,
  readdir,
  rm,
} from "node:fs/promises";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";

export const ownerCode = "isolated-dev-owner-code-00000";
export const registrationCode = "isolated-dev-registration-00000";
export const password = "isolated password 12345";

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    windowsHide: true,
    ...options,
  });
  if (result.error || result.status !== 0) {
    throw new Error(result.error?.message ?? result.stdout + result.stderr);
  }
  return result.stdout;
}

const hash = (value) => createHash("sha256").update(value).digest("hex");
const token = () => randomBytes(32).toString("hex");

export async function createFixture({
  port,
  users = [],
  legacy = false,
  prepareOnly = false,
  heartbeatMs,
} = {}) {
  const temp = await mkdtemp(join(tmpdir(), "rarrcord-test-"));
  const base = "https://localhost:" + (port ?? (await freePort()));
  const workerPort = await freePort();
  const build = resolve("dist/server");
  const state = join(temp, "data");
  const logs = [];
  const cookieJar = new Map();
  const configPath = join(temp, "wrangler.json");
  const cert = join(temp, "cert.pem");
  const key = join(temp, "key.pem");
  const toolEnv = {
    ...process.env,
    WRANGLER_SEND_METRICS: "false",
    CI: "true",
  };
  let gateway;
  let started = false;
  let sqlitePath;

  function http(
    path,
    {
      cookies = [],
      input,
      headers = {},
      method = input === undefined ? "GET" : "POST",
    } = {},
  ) {
    const payload =
      input instanceof URLSearchParams
        ? input.toString()
        : Buffer.isBuffer(input)
          ? input
          : input === undefined
            ? undefined
            : JSON.stringify(input);
    return new Promise((resolve, reject) => {
      const req = request(
        base + path,
        {
          method,
          rejectUnauthorized: false,
          family: 4,
          headers: {
            origin: base,
            cookie: cookies.join("; "),
            ...(payload === undefined
              ? {}
              : {
                  "content-type":
                    input instanceof URLSearchParams
                      ? "application/x-www-form-urlencoded"
                      : "application/json",
                  "content-length": Buffer.byteLength(payload),
                }),
            ...headers,
          },
        },
        (res) => {
          const data = [];
          res.on("data", (chunk) => data.push(chunk));
          res.on("end", () => {
            const body = Buffer.concat(data);
            let json;
            try {
              json = JSON.parse(body.toString());
            } catch {
              /* HTML and binary downloads */
            }
            resolve({
              status: res.statusCode,
              headers: res.headers,
              body,
              json,
            });
          });
          res.on("error", reject);
        },
      );
      req.on("error", reject);
      req.setTimeout(8_000, () =>
        req.destroy(new Error("Fixture request timed out")),
      );
      req.end(payload);
    });
  }

  async function stop() {
    if (!gateway || gateway.exitCode !== null || gateway.signalCode !== null)
      return;
    const stopped = once(gateway, "exit").catch(() => {});
    if (process.platform === "win32") {
      spawnSync("taskkill.exe", ["/PID", String(gateway.pid), "/T", "/F"], {
        windowsHide: true,
      });
    } else {
      gateway.kill("SIGTERM");
      const deadline = setTimeout(() => {
        try {
          process.kill(-gateway.pid, "SIGKILL");
        } catch {
          /* already closed */
        }
      }, 6_000).unref();
      await stopped;
      clearTimeout(deadline);
    }
    await stopped;
  }

  async function startOnce() {
    started = false;
    gateway = spawn(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", "deploy/vps/gateway.ts"],
      {
        detached: process.platform !== "win32",
        env: {
          ...toolEnv,
          RARRCORD_PORT: new URL(base).port,
          RARRCORD_WORKER_PORT: String(workerPort),
          RARRCORD_HOST: "127.0.0.1",
          RARRCORD_WRANGLER_CONFIG: configPath,
          RARRCORD_STATE: state,
          RARRCORD_PUBLIC_ORIGIN: base,
          RARRCORD_TLS_CERT: cert,
          RARRCORD_TLS_KEY: key,
          RARRCORD_RELEASE_FILE: join(temp, "release-id"),
          RARRCORD_REALTIME: legacy ? "0" : "1",
          ...(heartbeatMs
            ? { RARRCORD_HEARTBEAT_MS: String(heartbeatMs) }
            : {}),
        },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    for (const stream of [gateway.stdout, gateway.stderr]) {
      stream.on("data", (value) => {
        logs.push(value.toString());
        if (logs.length > 100) logs.shift();
      });
    }
    gateway.on("error", (error) => logs.push(error.message));
    const end = Date.now() + 35_000;
    while (Date.now() < end && gateway.exitCode === null) {
      const result = await http("/healthz").catch(() => undefined);
      if (result?.status === 200) {
        started = true;
        return;
      }
      await delay(100);
    }
    throw new Error("Local gateway never became ready.\n" + logs.join(""));
  }

  async function start() {
    try {
      await startOnce();
    } catch (error) {
      if (!error.message.includes("std::terminate")) throw error;
      // workerd occasionally aborts during initialization on Windows.
      await stop();
      await startOnce();
    }
  }

  async function register(username) {
    const response = await http("/signin-with-chatgpt", {
      input: new URLSearchParams({
        username,
        password,
        action: "register",
        code: username === "admin" ? ownerCode : registrationCode,
      }),
    });
    if (response.status !== 303)
      throw new Error("Registration failed: " + response.status);
    const values = response.headers["set-cookie"].map(
      (cookie) => cookie.split(";")[0],
    );
    const result = await http("/api/ra/enroll", { cookies: values, input: {} });
    if (result.status !== 200)
      throw new Error("Enrollment failed: " + result.status);
    if (result.headers["set-cookie"])
      values[1] = result.headers["set-cookie"][0].split(";")[0];
    cookieJar.set(username, values);
    return result.json;
  }

  const as = (user, path, input) =>
    http("/api/ra/" + path, { cookies: cookieJar.get(user), input });

  async function approve(username) {
    const result = await as("admin", "admin", {
      action: "account",
      target: "local:" + username,
      state: "approved",
      role: "member",
    });
    if (result.status !== 200)
      throw new Error("Approval failed: " + result.status);
    const session = await as(username, "enroll", {});
    if (!session.json?.active)
      throw new Error("Could not activate test account");
    cookieJar.get(username)[1] = session.headers["set-cookie"][0].split(";")[0];
  }

  try {
    const config = JSON.parse(
      await readFile(join(build, "wrangler.json"), "utf8"),
    );
    config.vars = {
      ...config.vars,
      RARRCORD_AUTH: "local",
      RARRCORD_PUBLIC_ORIGIN: base,
      RARRCORD_LOCAL_OWNER: "admin",
      RARRCORD_OWNER_EMAIL: "admin@rarrcord.invalid",
      RARRCORD_OWNER_CODE: ownerCode,
      RARRCORD_REGISTRATION_CODE: registrationCode,
    };
    config.main = resolve(build, config.main);
    if (config.assets?.directory)
      config.assets.directory = resolve(build, config.assets.directory);
    config.d1_databases[0].migrations_dir = "migrations";
    const migrations = join(temp, "migrations");
    await mkdir(migrations);
    for (const directory of ["drizzle", "deploy/vps"]) {
      for (const file of await readdir(directory))
        if (file.endsWith(".sql"))
          await cp(join(directory, file), join(migrations, file));
    }
    await writeFile(configPath, JSON.stringify(config));
    await writeFile(
      join(temp, "release-id"),
      run(process.execPath, ["deploy/vps/release-id.mjs"]),
    );
    const openssl =
      spawnSync("openssl", ["version"], { windowsHide: true }).error &&
      process.platform === "win32"
        ? "C:/Program Files/Git/usr/bin/openssl.exe"
        : "openssl";
    run(openssl, [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=DNS:localhost,IP:127.0.0.1",
      "-keyout",
      key,
      "-out",
      cert,
    ]);
    const migrate = () =>
      run(
        process.execPath,
        [
          "--import",
          "./scripts/sites-env.mjs",
          "./node_modules/wrangler/bin/wrangler.js",
          "d1",
          "migrations",
          "apply",
          "DB",
          "--local",
          "--config",
          configPath,
          "--persist-to",
          state,
        ],
        { env: toolEnv },
      );
    migrate();
    migrate();
    const directory = join(state, "v3", "d1", "miniflare-D1DatabaseObject");
    const databases = (await readdir(directory)).filter((name) =>
      name.endsWith(".sqlite"),
    );
    for (const candidate of databases) {
      const db = new DatabaseSync(join(directory, candidate), {
        readOnly: true,
      });
      try {
        if (
          db.prepare("SELECT name FROM sqlite_schema WHERE name='users'").get()
        )
          sqlitePath = join(directory, candidate);
      } finally {
        db.close();
      }
    }
    if (!sqlitePath)
      throw new Error("Fixture SQLite database did not receive migrations");

    function dbRun(callback) {
      const db = new DatabaseSync(sqlitePath);
      try {
        return callback(db);
      } finally {
        db.close();
      }
    }

    if (users.length)
      dbRun((db) => {
        db.exec("BEGIN");
        db.exec("INSERT INTO servers(id,name) VALUES('community','Community')");
        db.exec(
          "INSERT INTO channels(id,server,kind,name,category,position) VALUES('general','community','text','General','Text channels',0),('random','community','text','Random','Text channels',1),('gaming','community','voice','Gaming','Voice rooms',2)",
        );
        for (const username of users) {
          const local = token(),
            app = token(),
            uid = "local:" + username,
            now = Date.now();
          db.prepare(
            "INSERT INTO local_accounts(username,salt,password_hash) VALUES(?,'unused','unused')",
          ).run(username);
          db.prepare(
            "INSERT INTO users(id,username,name,state,role) VALUES(?,?,?,'approved',?)",
          ).run(
            uid,
            username,
            username,
            username === "admin" ? "admin" : "member",
          );
          db.prepare(
            "INSERT INTO members(server,uid) VALUES('community',?)",
          ).run(uid);
          db.prepare(
            "INSERT INTO local_sessions(token,username,expires) VALUES(?,?,?)",
          ).run(hash(local), username, now + 86_400_000);
          db.prepare(
            "INSERT INTO sessions(token,uid,epoch,expires) VALUES(?,?,0,?)",
          ).run(hash(app), uid, now + 86_400_000);
          cookieJar.set(username, [
            "__Host-rarr-local=" + local,
            "__Host-rarr=" + app,
          ]);
        }
        db.exec("COMMIT");
      });
    if (!prepareOnly) await start();
    return {
      base,
      http,
      as,
      register,
      approve,
      cookieJar,
      start,
      stop,
      dbRun,
      get started() {
        return started;
      },
      async close() {
        await stop();
        await rm(temp, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 100,
        });
      },
    };
  } catch (error) {
    await stop();
    await rm(temp, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
    throw error;
  }
}
