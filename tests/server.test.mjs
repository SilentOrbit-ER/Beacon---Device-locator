import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createAppServer } from "../server.mjs";

let server;
let origin;
let tempDirectory;

before(async () => {
  tempDirectory = mkdtempSync(join(tmpdir(), "beacon-test-"));
  server = await createAppServer(join(tempDirectory, "test.sqlite"));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  rmSync(tempDirectory, { recursive: true, force: true });
});

test("production startup requires a hosted database URL", async () => {
  const previousNodeEnv = process.env.NODE_ENV;
  const previousDatabaseUrl = process.env.DATABASE_URL;
  process.env.NODE_ENV = "production";
  delete process.env.DATABASE_URL;

  try {
    await assert.rejects(
      createAppServer(join(tempDirectory, "production.sqlite")),
      /DATABASE_URL must be configured when NODE_ENV=production/,
    );
  } finally {
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
  }
});

async function request(path, { method = "GET", cookie, body } = {}) {
  const headers = { origin };
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers["content-type"] = "application/json";

  const response = await fetch(`${origin}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await response.json();
  const setCookie = response.headers.get("set-cookie");
  return {
    status: response.status,
    json,
    cookie: setCookie?.split(";")[0],
  };
}

test("accounts keep device locations private and sharing is opt-in", async () => {
  const account = await request("/api/auth/register", {
    method: "POST",
    body: { email: "owner@example.test", password: "a-long-test-password" },
  });
  assert.equal(account.status, 201);

  const deviceId = "a".repeat(32);
  const registered = await request("/api/devices/register", {
    method: "POST",
    cookie: account.cookie,
    body: { deviceId, name: "Test phone" },
  });
  assert.equal(registered.status, 200);

  const deniedUntilOptIn = await request(`/api/devices/${deviceId}/location`, {
    method: "POST",
    cookie: account.cookie,
    body: { latitude: 51.5, longitude: -0.12, accuracy: 10 },
  });
  assert.equal(deniedUntilOptIn.status, 409);

  const enabled = await request(`/api/devices/${deviceId}/sharing`, {
    method: "PUT",
    cookie: account.cookie,
    body: { enabled: true, rememberSharing: true },
  });
  assert.equal(enabled.status, 200);

  const location = await request(`/api/devices/${deviceId}/location`, {
    method: "POST",
    cookie: account.cookie,
    body: { latitude: 51.5, longitude: -0.12, accuracy: 10 },
  });
  assert.equal(location.status, 200);

  const devices = await request("/api/devices", { cookie: account.cookie });
  assert.equal(devices.status, 200);
  assert.equal(devices.json.devices.length, 1);
  assert.equal(devices.json.devices[0].latitude, 51.5);
  assert.equal(devices.json.devices[0].longitude, -0.12);
  assert.equal(devices.json.devices[0].rememberSharing, true);

  const stranger = await request("/api/auth/register", {
    method: "POST",
    body: { email: "stranger@example.test", password: "another-long-password" },
  });
  const privateDevices = await request("/api/devices", { cookie: stranger.cookie });
  assert.equal(privateDevices.json.devices.length, 0);

  const disabled = await request(`/api/devices/${deviceId}/sharing`, {
    method: "PUT",
    cookie: account.cookie,
    body: { enabled: false, rememberSharing: false },
  });
  assert.equal(disabled.status, 200);

  const cleared = await request("/api/devices", { cookie: account.cookie });
  assert.equal(cleared.json.devices[0].sharingEnabled, false);
  assert.equal(cleared.json.devices[0].latitude, null);
});

test("a session cannot change another device's sharing settings", async () => {
  const account = await request("/api/auth/register", {
    method: "POST",
    body: { email: "second@example.test", password: "another-long-password" },
  });
  const deviceId = "b".repeat(32);
  await request("/api/devices/register", {
    method: "POST",
    cookie: account.cookie,
    body: { deviceId, name: "Owner phone" },
  });

  const otherDevice = await request(`/api/devices/${"c".repeat(32)}/sharing`, {
    method: "PUT",
    cookie: account.cookie,
    body: { enabled: true, rememberSharing: true },
  });
  assert.equal(otherDevice.status, 403);
});

test("the same account can see separately signed-in devices", async () => {
  const firstLogin = await request("/api/auth/register", {
    method: "POST",
    body: { email: "multi-device@example.test", password: "a-different-long-password" },
  });
  const firstDeviceId = "d".repeat(32);
  await request("/api/devices/register", {
    method: "POST",
    cookie: firstLogin.cookie,
    body: { deviceId: firstDeviceId, name: "First phone" },
  });
  await request(`/api/devices/${firstDeviceId}/sharing`, {
    method: "PUT",
    cookie: firstLogin.cookie,
    body: { enabled: true, rememberSharing: true },
  });
  await request(`/api/devices/${firstDeviceId}/location`, {
    method: "POST",
    cookie: firstLogin.cookie,
    body: { latitude: 40.7, longitude: -74, accuracy: 5 },
  });
  await request("/api/auth/logout", {
    method: "POST",
    cookie: firstLogin.cookie,
    body: {},
  });

  const secondLogin = await request("/api/auth/login", {
    method: "POST",
    body: { email: "multi-device@example.test", password: "a-different-long-password" },
  });
  const secondDeviceId = "e".repeat(32);
  await request("/api/devices/register", {
    method: "POST",
    cookie: secondLogin.cookie,
    body: { deviceId: secondDeviceId, name: "Second phone" },
  });

  const accountDevices = await request("/api/devices", { cookie: secondLogin.cookie });
  assert.equal(accountDevices.json.devices.length, 2);
  const firstDevice = accountDevices.json.devices.find((device) => device.id === firstDeviceId);
  assert.equal(firstDevice.rememberSharing, true);
  assert.equal(firstDevice.sharingEnabled, false);
  assert.equal(firstDevice.latitude, null);
  assert.equal(
    accountDevices.json.devices.find((device) => device.id === secondDeviceId).isCurrent,
    true,
  );
});

test("a pairing code adds a persistent device without enabling location sharing", async () => {
  const owner = await request("/api/auth/register", {
    method: "POST",
    body: { email: "pair-owner@example.test", password: "a-long-pairing-password" },
  });
  const ownerDeviceId = "f".repeat(32);
  await request("/api/devices/register", {
    method: "POST",
    cookie: owner.cookie,
    body: { deviceId: ownerDeviceId, name: "Owner phone" },
  });

  const issued = await request("/api/pairing-codes", {
    method: "POST",
    cookie: owner.cookie,
    body: {},
  });
  assert.equal(issued.status, 201);
  assert.match(issued.json.code, /^\d{8}$/);

  const pairedDeviceId = "1".repeat(32);
  const paired = await request("/api/auth/pair", {
    method: "POST",
    body: { code: issued.json.code, deviceId: pairedDeviceId, name: "New phone" },
  });
  assert.equal(paired.status, 200);
  assert.equal(paired.json.user.email, "pair-owner@example.test");
  assert.equal(paired.json.deviceId, pairedDeviceId);

  const reused = await request("/api/auth/pair", {
    method: "POST",
    body: { code: issued.json.code, deviceId: "2".repeat(32), name: "Another phone" },
  });
  assert.equal(reused.status, 401);

  const devices = await request("/api/devices", { cookie: paired.cookie });
  assert.equal(devices.status, 200);
  assert.equal(devices.json.devices.length, 2);
  const newlyPaired = devices.json.devices.find((device) => device.id === pairedDeviceId);
  assert.equal(newlyPaired.name, "New phone");
  assert.equal(newlyPaired.isCurrent, true);
  assert.equal(newlyPaired.sharingEnabled, false);
  assert.equal(newlyPaired.latitude, null);
});

test("expired pairing codes cannot add devices", async () => {
  const owner = await request("/api/auth/register", {
    method: "POST",
    body: { email: "expired-pair@example.test", password: "a-long-expiry-password" },
  });
  await request("/api/devices/register", {
    method: "POST",
    cookie: owner.cookie,
    body: { deviceId: "3".repeat(32), name: "Owner device" },
  });
  const issued = await request("/api/pairing-codes", {
    method: "POST",
    cookie: owner.cookie,
    body: {},
  });
  assert.equal(issued.status, 201);

  const database = new DatabaseSync(join(tempDirectory, "test.sqlite"));
  database.prepare("UPDATE pairing_codes SET expires_at = 0").run();
  database.close();

  const expired = await request("/api/auth/pair", {
    method: "POST",
    body: { code: issued.json.code, deviceId: "4".repeat(32), name: "Expired phone" },
  });
  assert.equal(expired.status, 401);
});
