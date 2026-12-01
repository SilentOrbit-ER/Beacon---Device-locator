# Beacon

Beacon is a consent-based device-location demo. Sign in with an account to see its saved devices; each device is registered automatically and must separately enable location sharing. The account dashboard shows each device's latest shared location; stopping sharing or signing out clears that device's saved coordinates. No location history is kept.

## Run locally

Requires Node.js 22.13 or later.

```powershell
npm install
npm run dev
```

Open [http://127.0.0.1:5173](http://127.0.0.1:5173). Create an account on the first device, then sign in with that account on other devices. Each device needs its own location permission and sharing opt-in.

From **Add device**, choose manual sign-in on the target device or generate a one-time code on an already signed-in device. To use a code, choose **Add device with a one-time code** on the target device's sign-in screen and enter it there. Codes expire after 10 minutes, can be used once, and add the device to the same account with location sharing off by default.

The local database is written to `data/beacon.sqlite`. Keep it private: it contains account emails and the latest opted-in device locations. In **Find my phone**, select a device to see its latest received GPS fix. Starting location service requires an explicit action and permission on that device; the button opts in to resume sharing when Beacon is reopened and permission remains granted. Browsers do not guarantee background tracking, and one device cannot start location sharing remotely on another.

## Deploying for multiple phones

The development link is available only on this computer. To use phones remotely, deploy the built app and API behind HTTPS on a host reachable by all devices, and use a hosted database so accounts and locations survive app restarts.

The included `render.yaml` configures a free Render web service. Create a free PostgreSQL project on Neon and copy its pooled connection string. In Render, create a **Blueprint** from this repository and set `DATABASE_URL` to that connection string when prompted. Render then builds and serves the app at a public HTTPS URL. Free Render services can sleep when idle, and Neon free databases scale to zero; the first request after inactivity may take longer, but database data is retained. The Neon free plan has usage limits.

For local development and tests, Beacon uses `data/beacon.sqlite`. In production, `DATABASE_URL` is required and the app uses PostgreSQL. The hosted database starts empty; local SQLite accounts and locations are not copied automatically. The app uses the incoming host and forwarded protocol to validate same-origin requests. If you use a custom domain, set `APP_ORIGIN` to its exact HTTPS origin (for example, `https://beacon.example.com`). The database stores account emails and the latest opted-in device locations.

This starter has password-based accounts but no email verification or password recovery. Review authentication, database access, backups, and hosting security before using it with real devices.
