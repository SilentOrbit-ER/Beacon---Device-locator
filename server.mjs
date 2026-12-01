import { createHash, randomBytes, randomInt, scryptSync, timingSafeEqual, randomUUID } from "node:crypto";
import { createReadStream, mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, extname, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const projectRoot = dirname(fileURLToPath(import.meta.url));
const sessionCookieName = "beacon_session";
const sessionLifetimeMs = 30 * 24 * 60 * 60 * 1000;
const bodyLimitBytes = 16 * 1024;
const deviceIdPattern = /^[a-f0-9]{32}$/;
const mimeTypes = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function hashToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

function parseCookies(header = "") {
  return new Map(
    header
      .split(";")
      .map((part) => part.trim().split("="))
      .filter(([name, value]) => name && value)
      .map(([name, ...value]) => [name, decodeURIComponent(value.join("="))]),
  );
}

function readSession(request, database) {
  const token = parseCookies(request.headers.cookie).get(sessionCookieName);
  if (!token) {
    return null;
  }

  const row = database
    .prepare(
      `SELECT sessions.token_hash, sessions.user_id, sessions.device_id, users.email
       FROM sessions JOIN users ON users.id = sessions.user_id
       WHERE sessions.token_hash = ? AND sessions.expires_at > ?`,
    )
    .get(hashToken(token), Date.now());

  return row ?? null;
}

function sendJson(response, status, value, headers = {}) {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body),
    "Content-Type": "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
    ...headers,
  });
  response.end(body);
}

function sessionCookie(token, maxAge, secure) {
  return [
    `${sessionCookieName}=${encodeURIComponent(token)}`,
    "HttpOnly",
    "Path=/",
    "SameSite=Lax",
    `Max-Age=${maxAge}`,
    ...(secure ? ["Secure"] : []),
  ].join("; ");
}

function requireSameOrigin(request, expectedOrigin) {
  if (!expectedOrigin || request.headers.origin !== expectedOrigin) {
    throw new HttpError(403, "Request origin was not allowed.");
  }
}

function getExpectedOrigin(request) {
  const configuredOrigin = process.env.APP_ORIGIN;
  if (configuredOrigin) {
    return new URL(configuredOrigin).origin;
  }

  const forwardedProto = request.headers["x-forwarded-proto"]?.split(",")[0]?.trim();
  const protocol = forwardedProto || (request.socket.encrypted ? "https" : "http");
  return `${protocol}://${request.headers.host}`;
}

async function readJsonBody(request) {
  const contentType = request.headers["content-type"]?.split(";")[0]?.trim();
  if (contentType !== "application/json") {
    throw new HttpError(415, "Content-Type must be application/json.");
  }

  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of request) {
    totalBytes += chunk.length;
    if (totalBytes > bodyLimitBytes) {
      throw new HttpError(413, "Request body is too large.");
    }
    chunks.push(chunk);
  }

  try {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new HttpError(400, "Request body must be a JSON object.");
    }
    return body;
  } catch {
    throw new HttpError(400, "Request body must contain a valid JSON object.");
  }
}

function isValidEmail(email) {
  return typeof email === "string" &&
    email.length <= 254 &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function isValidPassword(password) {
  return typeof password === "string" && password.length >= 12 && password.length <= 128;
}

function isValidDeviceName(name) {
  return typeof name === "string" && name.trim().length > 0 && name.trim().length <= 48;
}

function jsonDevice(row, now) {
  const sharingEnabled = Boolean(row.sharing_enabled);
  const isOnline = sharingEnabled &&
    row.last_seen_at !== null &&
    now - row.last_seen_at <= 45_000;

  return {
    id: row.id,
    name: row.name,
    isCurrent: Boolean(row.is_current),
    sharingEnabled,
    isOnline,
    latitude: row.latitude,
    longitude: row.longitude,
    accuracy: row.accuracy,
    updatedAt: row.location_updated_at,
    lastSeenAt: row.last_seen_at,
    rememberSharing: Boolean(row.remember_sharing),
  };
}

function createDatabase(databasePath) {
  mkdirSync(dirname(databasePath), { recursive: true });
  const database = new DatabaseSync(databasePath);
  database.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA secure_delete = ON;

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL COLLATE NOCASE UNIQUE,
      password_salt BLOB NOT NULL,
      password_hash BLOB NOT NULL,
      created_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      device_id TEXT,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS devices (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      name TEXT NOT NULL,
      sharing_enabled INTEGER NOT NULL DEFAULT 0,
      remember_sharing INTEGER NOT NULL DEFAULT 0,
      latitude REAL,
      longitude REAL,
      accuracy REAL,
      location_updated_at INTEGER,
      last_seen_at INTEGER,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, id)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS pairing_codes (
      code_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_by_device_id TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      used_at INTEGER
    ) STRICT;
  `);
  return database;
}

function createRateLimiter() {
  const failures = new Map();
  const windowMs = 15 * 60 * 1000;
  const maxAttempts = 10;

  const clientKey = (request) => {
    if (process.env.TRUST_PROXY === "1") {
      const forwardedFor = request.headers["x-forwarded-for"]?.split(",")[0]?.trim();
      if (forwardedFor) return forwardedFor;
    }
    return request.socket.remoteAddress ?? "unknown";
  };

  const getEntry = (request) => {
    const now = Date.now();
    const key = clientKey(request);
    let entry = failures.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      failures.set(key, entry);
    }
    if (failures.size > 1000) {
      for (const [address, value] of failures) {
        if (value.resetAt <= now) {
          failures.delete(address);
        }
      }
    }
    return { key, entry };
  };

  return {
    check(request) {
      const { entry } = getEntry(request);
      if (entry.count >= maxAttempts) {
        throw new HttpError(429, "Too many sign-in attempts. Try again later.");
      }
    },
    fail(request) {
      const { entry } = getEntry(request);
      entry.count += 1;
    },
    reset(request) {
      failures.delete(clientKey(request));
    },
  };
}

function publicDirectory(database, request, response, pathname) {
  const buildDirectory = resolve(projectRoot, "dist");
  const requestedPath = pathname === "/" ? "index.html" : decodeURIComponent(pathname).slice(1);
  let filePath = resolve(buildDirectory, requestedPath);

  if (!filePath.startsWith(`${buildDirectory}${sep}`) && filePath !== buildDirectory) {
    sendJson(response, 404, { error: "Not found." });
    return;
  }

  if (!extname(filePath)) {
    filePath = resolve(buildDirectory, "index.html");
  }

  createReadStream(filePath)
    .on("error", () => sendJson(response, 404, { error: "Not found." }))
    .on("open", () => {
      const headers = {
        "Cache-Control": filePath.endsWith("index.html") ? "no-cache" : "public, max-age=31536000, immutable",
        "Content-Type": mimeTypes[extname(filePath)] ?? "application/octet-stream",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
      };
      response.writeHead(200, headers);
    })
    .pipe(response);
}

export function createAppServer(databasePath = resolve(projectRoot, "data", "beacon.sqlite")) {
  const database = createDatabase(databasePath);
  const secureCookies = process.env.NODE_ENV === "production";
  const limitAuthAttempts = createRateLimiter();
  const limitPairAttempts = createRateLimiter();
  const server = createServer(async (request, response) => {
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("X-Frame-Options", "DENY");
    response.setHeader("Permissions-Policy", "geolocation=(self)");

    const url = new URL(request.url ?? "/", "http://localhost");
    if (!url.pathname.startsWith("/api/")) {
      publicDirectory(database, request, response, url.pathname);
      return;
    }

    try {
      const expectedOrigin = getExpectedOrigin(request);
      const currentTime = Date.now();

      if (request.method === "GET" && url.pathname === "/api/session") {
        const session = readSession(request, database);
        if (!session) {
          sendJson(response, 401, { error: "Sign in to continue." });
          return;
        }
        sendJson(response, 200, {
          user: { id: session.user_id, email: session.email },
          deviceId: session.device_id,
        });
        return;
      }

      if (request.method === "POST" && url.pathname === "/api/auth/pair") {
        requireSameOrigin(request, expectedOrigin);
        limitPairAttempts.check(request);
        const body = await readJsonBody(request);
        const code = typeof body.code === "string" ? body.code.trim() : "";
        const deviceId = body.deviceId;
        const name = typeof body.name === "string" ? body.name.trim() : "";

        if (!/^\d{8}$/.test(code) || typeof deviceId !== "string" ||
            !deviceIdPattern.test(deviceId) || !isValidDeviceName(name)) {
          limitPairAttempts.fail(request);
          sendJson(response, 400, { error: "Enter a valid pairing code and device name." });
          return;
        }

        const pairing = database
          .prepare(
            `SELECT pairing_codes.user_id, users.email
             FROM pairing_codes JOIN users ON users.id = pairing_codes.user_id
             WHERE pairing_codes.code_hash = ? AND pairing_codes.expires_at > ?
               AND pairing_codes.used_at IS NULL`,
          )
          .get(hashToken(code), currentTime);

        if (!pairing) {
          limitPairAttempts.fail(request);
          sendJson(response, 401, { error: "That pairing code is invalid, expired, or already used." });
          return;
        }

        const token = randomBytes(32).toString("base64url");
        database.exec("BEGIN IMMEDIATE");
        try {
          const claimed = database
            .prepare(
              `UPDATE pairing_codes SET used_at = ?
               WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?`,
            )
            .run(currentTime, hashToken(code), currentTime);

          if (claimed.changes !== 1) {
            database.exec("ROLLBACK");
            limitPairAttempts.fail(request);
            sendJson(response, 401, { error: "That pairing code is invalid, expired, or already used." });
            return;
          }

          database
            .prepare(
              `INSERT INTO devices (user_id, id, name, created_at)
               VALUES (?, ?, ?, ?)
               ON CONFLICT(user_id, id) DO UPDATE SET
                 name = excluded.name, sharing_enabled = 0, remember_sharing = 0,
                 latitude = NULL, longitude = NULL, accuracy = NULL,
                 location_updated_at = NULL, last_seen_at = NULL`,
            )
            .run(pairing.user_id, deviceId, name, currentTime);
          database
            .prepare(
              "INSERT INTO sessions (token_hash, user_id, device_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?)",
            )
            .run(hashToken(token), pairing.user_id, deviceId, currentTime + sessionLifetimeMs, currentTime);
          database.exec("COMMIT");
        } catch (error) {
          database.exec("ROLLBACK");
          throw error;
        }

        limitPairAttempts.reset(request);
        sendJson(
          response,
          200,
          { user: { id: pairing.user_id, email: pairing.email }, deviceId },
          { "Set-Cookie": sessionCookie(token, sessionLifetimeMs / 1000, secureCookies) },
        );
        return;
      }

      if (
        request.method === "POST" &&
        (url.pathname === "/api/auth/register" || url.pathname === "/api/auth/login")
      ) {
        requireSameOrigin(request, expectedOrigin);
        limitAuthAttempts.check(request);
        const body = await readJsonBody(request);
        const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
        const password = body.password;

        if (!isValidEmail(email) || !isValidPassword(password)) {
          limitAuthAttempts.fail(request);
          sendJson(response, 400, {
            error: "Enter a valid email and a password between 12 and 128 characters.",
          });
          return;
        }

        let user;
        if (url.pathname === "/api/auth/register") {
          if (database.prepare("SELECT 1 FROM users WHERE email = ?").get(email)) {
            limitAuthAttempts.fail(request);
            sendJson(response, 409, { error: "An account with that email already exists." });
            return;
          }

          const userId = randomUUID();
          const salt = randomBytes(16);
          const passwordHash = scryptSync(password, salt, 64);
          database
            .prepare(
              "INSERT INTO users (id, email, password_salt, password_hash, created_at) VALUES (?, ?, ?, ?, ?)",
            )
            .run(userId, email, salt, passwordHash, currentTime);
          user = { id: userId, email };
        } else {
          const row = database
            .prepare("SELECT id, email, password_salt, password_hash FROM users WHERE email = ?")
            .get(email);
          if (!row) {
            limitAuthAttempts.fail(request);
            sendJson(response, 401, { error: "Email or password is incorrect." });
            return;
          }

          const expectedHash = Buffer.from(row.password_hash);
          const actualHash = scryptSync(password, Buffer.from(row.password_salt), expectedHash.length);
          if (!timingSafeEqual(actualHash, expectedHash)) {
            limitAuthAttempts.fail(request);
            sendJson(response, 401, { error: "Email or password is incorrect." });
            return;
          }
          user = { id: row.id, email: row.email };
        }

        limitAuthAttempts.reset(request);
        const token = randomBytes(32).toString("base64url");
        database
          .prepare("INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)")
          .run(hashToken(token), user.id, currentTime + sessionLifetimeMs, currentTime);
        sendJson(
          response,
          url.pathname === "/api/auth/register" ? 201 : 200,
          { user },
          { "Set-Cookie": sessionCookie(token, sessionLifetimeMs / 1000, secureCookies) },
        );
        return;
      }

      if (url.pathname.startsWith("/api/")) {
        if (request.method !== "GET") {
          requireSameOrigin(request, expectedOrigin);
        }
        const session = readSession(request, database);
        if (!session) {
          sendJson(response, 401, { error: "Your session has expired. Sign in again." });
          return;
        }

        if (request.method === "POST" && url.pathname === "/api/auth/logout") {
          if (session.device_id) {
            database
              .prepare(
                `UPDATE devices SET sharing_enabled = 0, latitude = NULL, longitude = NULL,
                 accuracy = NULL, location_updated_at = NULL, last_seen_at = ?
                 WHERE user_id = ? AND id = ?`,
              )
              .run(currentTime, session.user_id, session.device_id);
            database
              .prepare("DELETE FROM pairing_codes WHERE user_id = ? AND created_by_device_id = ?")
              .run(session.user_id, session.device_id);
          }
          database.prepare("DELETE FROM sessions WHERE token_hash = ?").run(session.token_hash);
          sendJson(response, 200, { ok: true }, {
            "Set-Cookie": sessionCookie("", 0, secureCookies),
          });
          return;
        }

        if (request.method === "POST" && url.pathname === "/api/pairing-codes") {
          if (!session.device_id) {
            sendJson(response, 409, { error: "Register this device before adding another one." });
            return;
          }

          const body = await readJsonBody(request);
          if (Object.keys(body).length !== 0) {
            sendJson(response, 400, { error: "Pairing-code requests do not accept extra data." });
            return;
          }

          const code = String(randomInt(10_000_000, 100_000_000));
          const expiresAt = currentTime + 10 * 60 * 1000;
          database.prepare("DELETE FROM pairing_codes WHERE user_id = ?").run(session.user_id);
          database
            .prepare(
              `INSERT INTO pairing_codes
               (code_hash, user_id, created_by_device_id, expires_at, created_at)
               VALUES (?, ?, ?, ?, ?)`,
            )
            .run(hashToken(code), session.user_id, session.device_id, expiresAt, currentTime);
          sendJson(response, 201, { code, expiresAt });
          return;
        }

        if (request.method === "POST" && url.pathname === "/api/devices/register") {
          const body = await readJsonBody(request);
          const deviceId = body.deviceId;
          const name = typeof body.name === "string" ? body.name.trim() : "";
          if (typeof deviceId !== "string" || !deviceIdPattern.test(deviceId) || !isValidDeviceName(name)) {
            sendJson(response, 400, { error: "A valid device ID and name are required." });
            return;
          }

          database
            .prepare(
              `INSERT INTO devices (user_id, id, name, created_at)
               VALUES (?, ?, ?, ?)
               ON CONFLICT(user_id, id) DO UPDATE SET name = excluded.name`,
            )
            .run(session.user_id, deviceId, name, currentTime);
          database
            .prepare("UPDATE sessions SET device_id = ? WHERE token_hash = ?")
            .run(deviceId, session.token_hash);
          sendJson(response, 200, { deviceId });
          return;
        }

        if (request.method === "GET" && url.pathname === "/api/devices") {
          const rows = database
            .prepare(
              `SELECT devices.*,
                 CASE WHEN devices.id = ? THEN 1 ELSE 0 END AS is_current
               FROM devices WHERE user_id = ? ORDER BY created_at DESC`,
            )
            .all(session.device_id, session.user_id);
          sendJson(response, 200, { devices: rows.map((row) => jsonDevice(row, currentTime)) });
          return;
        }

        const deviceRoute = url.pathname.match(/^\/api\/devices\/([a-f0-9]{32})\/(sharing|location)$/);
        if (deviceRoute && (request.method === "PUT" || request.method === "POST")) {
          const [, deviceId, action] = deviceRoute;
          if (!session.device_id || session.device_id !== deviceId) {
            sendJson(response, 403, { error: "A device can only change its own sharing settings." });
            return;
          }

          const body = await readJsonBody(request);
          const device = database
            .prepare("SELECT id FROM devices WHERE user_id = ? AND id = ?")
            .get(session.user_id, deviceId);
          if (!device) {
            sendJson(response, 404, { error: "Device not found." });
            return;
          }

          if (action === "sharing" && request.method === "PUT") {
            if (typeof body.enabled !== "boolean" || typeof body.rememberSharing !== "boolean") {
              sendJson(response, 400, { error: "Sharing and remember preferences are required." });
              return;
            }

            if (body.enabled) {
              database
                .prepare(
                  "UPDATE devices SET sharing_enabled = 1, remember_sharing = ?, last_seen_at = ? WHERE user_id = ? AND id = ?",
                )
                .run(Number(body.rememberSharing), currentTime, session.user_id, deviceId);
            } else {
              database
                .prepare(
                  `UPDATE devices SET sharing_enabled = 0, remember_sharing = ?, latitude = NULL,
                   longitude = NULL, accuracy = NULL, location_updated_at = NULL, last_seen_at = ?
                   WHERE user_id = ? AND id = ?`,
                )
                .run(Number(body.rememberSharing), currentTime, session.user_id, deviceId);
            }
            sendJson(response, 200, { ok: true });
            return;
          }

          if (action === "location" && request.method === "POST") {
            const { latitude, longitude, accuracy } = body;
            if (
              !Number.isFinite(latitude) ||
              latitude < -90 ||
              latitude > 90 ||
              !Number.isFinite(longitude) ||
              longitude < -180 ||
              longitude > 180 ||
              !Number.isFinite(accuracy) ||
              accuracy < 0 ||
              accuracy > 100_000
            ) {
              sendJson(response, 400, { error: "Valid coordinates and accuracy are required." });
              return;
            }

            const result = database
              .prepare(
                `UPDATE devices SET latitude = ?, longitude = ?, accuracy = ?,
                 location_updated_at = ?, last_seen_at = ?
                 WHERE user_id = ? AND id = ? AND sharing_enabled = 1`,
              )
              .run(latitude, longitude, accuracy, currentTime, currentTime, session.user_id, deviceId);
            if (result.changes === 0) {
              sendJson(response, 409, { error: "Enable location sharing on this device first." });
              return;
            }
            sendJson(response, 200, { ok: true, updatedAt: currentTime });
            return;
          }
        }

        sendJson(response, 404, { error: "API route not found." });
        return;
      }
    } catch (error) {
      if (error instanceof HttpError) {
        sendJson(response, error.status, { error: error.message });
        return;
      }

      console.error("Request failed:", error);
      sendJson(response, 500, { error: "The server could not complete the request." });
    }
  });

  server.on("close", () => database.close());
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT ?? 3001);
  const host = process.env.HOST ?? "127.0.0.1";
  const server = createAppServer();

  server.listen(port, host, () => {
    console.log(`Beacon API ready at http://${host}:${port}`);
  });
}
