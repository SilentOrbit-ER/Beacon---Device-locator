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

The development link is available only on this computer. To use phones remotely, deploy the built app and API behind HTTPS on a host reachable by all devices, with a persistent private database volume. Build with `npm run build`, then run `npm start` with `NODE_ENV=production`, `HOST=0.0.0.0`, and `APP_ORIGIN=https://your-domain`. Configure the HTTPS reverse proxy to pass the original `Host` and `X-Forwarded-Proto` headers. Set `TRUST_PROXY=1` only when the app is behind a trusted proxy that overwrites `X-Forwarded-For`.

This starter has password-based accounts but no email verification or password recovery. Review authentication, database access, backups, and hosting security before using it with real devices.
