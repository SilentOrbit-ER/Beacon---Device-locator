import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import "./TrackingApp.css";

type User = {
  id: string;
  email: string;
};

type Device = {
  id: string;
  name: string;
  isCurrent: boolean;
  sharingEnabled: boolean;
  isOnline: boolean;
  latitude: number | null;
  longitude: number | null;
  accuracy: number | null;
  updatedAt: number | null;
  lastSeenAt: number | null;
  rememberSharing: boolean;
};

type DeviceLocation = {
  latitude: number;
  longitude: number;
  accuracy: number;
  updatedAt: Date;
};

class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

async function apiRequest<T>(
  path: string,
  method = "GET",
  body?: Record<string, unknown>,
): Promise<T> {
  const response = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const result = await response.json() as { error?: string } & T;

  if (!response.ok) {
    throw new ApiError(result.error || "The server could not complete the request.", response.status);
  }

  return result;
}

function getDeviceId() {
  const storageKey = "beacon.device-id";
  const savedId = window.localStorage.getItem(storageKey);
  if (savedId && /^[a-f0-9]{32}$/.test(savedId)) {
    return savedId;
  }

  const id = Array.from(window.crypto.getRandomValues(new Uint8Array(16)))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  window.localStorage.setItem(storageKey, id);
  return id;
}

function suggestedDeviceName() {
  const agent = navigator.userAgent;
  const platform = /iPhone|iPad/.test(agent)
    ? "iPhone"
    : /Android/.test(agent)
      ? "Android device"
      : /Windows/.test(agent)
        ? "Windows PC"
        : /Macintosh/.test(agent)
          ? "Mac"
          : "Browser device";
  const browser = /Edg\//.test(agent)
    ? "Edge"
    : /Firefox\//.test(agent)
      ? "Firefox"
      : /Chrome\//.test(agent)
        ? "Chrome"
        : /Safari\//.test(agent)
          ? "Safari"
          : "browser";
  return `${platform} · ${browser}`;
}

export default function TrackingApp() {
  const [user, setUser] = useState<User | null>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [authMode, setAuthMode] = useState<"login" | "register" | "pair">("login");
  const [activeTab, setActiveTab] = useState<"devices" | "add">("devices");
  const [addDeviceMethod, setAddDeviceMethod] = useState<"manual" | "code">("manual");
  const [deviceName, setDeviceName] = useState(suggestedDeviceName);
  const [pairingCode, setPairingCode] = useState("");
  const [generatedPairingCode, setGeneratedPairingCode] = useState("");
  const [pairingExpiresAt, setPairingExpiresAt] = useState<number | null>(null);
  const [pairingBusy, setPairingBusy] = useState(false);
  const [currentDeviceId, setCurrentDeviceId] = useState("");
  const [sessionChecked, setSessionChecked] = useState(false);
  const [selectedDeviceId, setSelectedDeviceId] = useState("");
  const [devices, setDevices] = useState<Device[]>([]);
  const [rememberSharing, setRememberSharing] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const watchId = useRef<number | null>(null);
  const heartbeatId = useRef<number | null>(null);
  const latestPosition = useRef<GeolocationPosition | null>(null);
  const sharingRef = useRef(false);

  const currentDevice = devices.find((device) => device.id === currentDeviceId);
  const selectedDevice = devices.find((device) => device.id === selectedDeviceId);
  const location: DeviceLocation | null =
    selectedDevice?.latitude !== null && selectedDevice?.latitude !== undefined &&
    selectedDevice.longitude !== null && selectedDevice.updatedAt !== null
      ? {
          latitude: selectedDevice.latitude,
          longitude: selectedDevice.longitude,
          accuracy: selectedDevice.accuracy ?? 0,
          updatedAt: new Date(selectedDevice.updatedAt),
        }
      : null;

  const refreshDevices = async () => {
    const result = await apiRequest<{ devices: Device[] }>("/api/devices");
    setDevices(result.devices);
    return result.devices;
  };

  const stopLocalTracking = () => {
    sharingRef.current = false;
    latestPosition.current = null;
    if (watchId.current !== null) {
      navigator.geolocation.clearWatch(watchId.current);
      watchId.current = null;
    }
    if (heartbeatId.current !== null) {
      window.clearInterval(heartbeatId.current);
      heartbeatId.current = null;
    }
    setSharing(false);
  };

  const saveSharingPreference = async (
    deviceId: string,
    enabled: boolean,
    remember: boolean,
  ) => {
    await apiRequest(
      `/api/devices/${deviceId}/sharing`,
      "PUT",
      { enabled, rememberSharing: remember },
    );
    const updatedDevices = await refreshDevices();
    return updatedDevices.find((device) => device.id === deviceId);
  };

  const stopSharing = async (
    remember = false,
    deviceId = currentDeviceId,
  ) => {
    stopLocalTracking();
    setRememberSharing(remember);
    if (!deviceId) return;

    try {
      await saveSharingPreference(deviceId, false, remember);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Could not update sharing settings.");
    }
  };

  const sendPosition = async (deviceId: string, position: GeolocationPosition) => {
    if (!sharingRef.current) return;

    const locationUpdate = {
      latitude: position.coords.latitude,
      longitude: position.coords.longitude,
      accuracy: position.coords.accuracy,
    };

    try {
      await apiRequest(`/api/devices/${deviceId}/location`, "POST", locationUpdate);
      const updatedAt = Date.now();
      setDevices((currentDevices) =>
        currentDevices.map((device) =>
          device.id === deviceId
            ? {
                ...device,
                ...locationUpdate,
                isOnline: true,
                sharingEnabled: true,
                updatedAt,
                lastSeenAt: updatedAt,
              }
            : device,
        ),
      );
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Location could not be shared.");
      void stopSharing(rememberSharing, deviceId);
    }
  };

  const startSharing = async (
    deviceId = currentDeviceId,
    remember = rememberSharing,
  ) => {
    setError("");

    if (!deviceId) {
      setError("Sign in on this device before enabling location sharing.");
      return;
    }
    if (!("geolocation" in navigator)) {
      setError("Location is not supported by this browser.");
      return;
    }
    if (!window.isSecureContext) {
      setError("Location access requires HTTPS or localhost.");
      return;
    }

    try {
      await saveSharingPreference(deviceId, true, remember);
      setRememberSharing(remember);
      sharingRef.current = true;
      setSharing(true);
      setNotice("Sharing is active while this app is open. Background tracking is not supported by this browser.");
      watchId.current = navigator.geolocation.watchPosition(
        (position) => {
          latestPosition.current = position;
          void sendPosition(deviceId, position);
        },
        (positionError) => {
          void stopSharing(remember, deviceId);
          if (positionError.code === positionError.PERMISSION_DENIED) {
            setError("Location permission was denied. Allow it in your browser settings to continue.");
          } else if (positionError.code === positionError.POSITION_UNAVAILABLE) {
            setError("Your device could not determine its location.");
          } else {
            setError("Location lookup timed out. Please try again.");
          }
        },
        { enableHighAccuracy: true, maximumAge: 10000, timeout: 15000 },
      );
      heartbeatId.current = window.setInterval(() => {
        if (latestPosition.current) {
          void sendPosition(deviceId, latestPosition.current);
        }
      }, 15000);
    } catch (requestError) {
      stopLocalTracking();
      await saveSharingPreference(deviceId, false, remember).catch((stopError: unknown) => {
        setError(stopError instanceof Error ? stopError.message : "Could not disable location sharing.");
      });
      setError(requestError instanceof Error ? requestError.message : "Could not start location sharing.");
    }
  };

  const registerCurrentDevice = async (name: string) => {
    const deviceId = getDeviceId();
    await apiRequest("/api/devices/register", "POST", { deviceId, name });
    const registeredDevices = await refreshDevices();
    setDeviceName(name);
    setCurrentDeviceId(deviceId);
    setSelectedDeviceId((selectedId) => selectedId || deviceId);
    const device = registeredDevices.find((item) => item.id === deviceId);
    setRememberSharing(device?.rememberSharing ?? false);
    return { deviceId, device, registeredDevices };
  };

  const resumeRememberedSharing = async (deviceId: string, device: Device | undefined) => {
    if (!device?.rememberSharing) return;

    const permission = navigator.permissions
      ? await navigator.permissions.query({ name: "geolocation" })
      : null;

    if (permission?.state === "granted") {
      await startSharing(deviceId, true);
    } else {
      await saveSharingPreference(deviceId, false, true);
      setNotice("Sharing is paused. Allow location access again and start sharing to resume.");
    }
  };

  useEffect(() => {
    let active = true;

    const restoreSession = async () => {
      try {
        const session = await apiRequest<{ user: User; deviceId: string | null }>("/api/session");
        if (!active) return;

        if (!session.deviceId) {
          const registered = await registerCurrentDevice(deviceName);
          setUser(session.user);
          await resumeRememberedSharing(registered.deviceId, registered.device);
        } else {
          setCurrentDeviceId(session.deviceId);
          const registeredDevices = await refreshDevices();
          const thisDevice = registeredDevices.find((device) => device.id === session.deviceId);
          setDeviceName(thisDevice?.name ?? deviceName);
          setRememberSharing(thisDevice?.rememberSharing ?? false);
          setSelectedDeviceId(session.deviceId);
          setUser(session.user);
          await resumeRememberedSharing(session.deviceId, thisDevice);
        }
      } catch (requestError) {
        if (!(requestError instanceof ApiError && requestError.status === 401)) {
          setError(requestError instanceof Error ? requestError.message : "Could not connect to the location server.");
        }
      } finally {
        if (active) {
          setBusy(false);
          setSessionChecked(true);
        }
      }
    };

    void restoreSession();
    return () => {
      active = false;
      sharingRef.current = false;
      if (watchId.current !== null) navigator.geolocation.clearWatch(watchId.current);
      if (heartbeatId.current !== null) window.clearInterval(heartbeatId.current);
    };
  }, []);

  useEffect(() => {
    if (!user) return;

    const intervalId = window.setInterval(() => {
      void refreshDevices().catch((requestError: unknown) => {
        if (requestError instanceof ApiError && requestError.status === 401) {
          stopLocalTracking();
          setUser(null);
          setError("Your session expired. Sign in again to view your devices.");
        } else {
          setError(requestError instanceof Error ? requestError.message : "Could not refresh device locations.");
        }
      });
    }, 5000);

    return () => window.clearInterval(intervalId);
  }, [user]);

  const handleAuth = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError("");
    setNotice("");
    setBusy(true);

    try {
      if (authMode === "pair") {
        const paired = await apiRequest<{ user: User; deviceId: string }>("/api/auth/pair", "POST", {
          code: pairingCode.trim(),
          deviceId: getDeviceId(),
          name: suggestedDeviceName(),
        });
        const pairedDevices = (await apiRequest<{ devices: Device[] }>("/api/devices")).devices;
        setUser(paired.user);
        setEmail(paired.user.email);
        setPassword("");
        setPairingCode("");
        setAuthMode("login");
        setCurrentDeviceId(paired.deviceId);
        setSelectedDeviceId(paired.deviceId);
        setRememberSharing(false);
        setActiveTab("devices");
        setDevices(pairedDevices);
        setNotice("Device added to your account. Location sharing remains off until enabled on this device.");
        return;
      }

      const endpoint = authMode === "register" ? "/api/auth/register" : "/api/auth/login";
      const result = await apiRequest<{ user: User }>(endpoint, "POST", {
        email: email.trim(),
        password,
      });
      const localDeviceId = getDeviceId();
      const accountDevices = await apiRequest<{ devices: Device[] }>("/api/devices");
      const existingDevice = accountDevices.devices.find((device) => device.id === localDeviceId);
      const registered = await registerCurrentDevice(existingDevice?.name ?? suggestedDeviceName());
      setUser(result.user);
      setEmail(result.user.email);
      setPassword("");
      setEmail("");
      setAuthMode("login");
      setSelectedDeviceId(registered.deviceId);
      setActiveTab("devices");
      await resumeRememberedSharing(registered.deviceId, registered.device);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Sign-in failed.");
    } finally {
      setBusy(false);
    }
  };

  const createPairingCode = async () => {
    setPairingBusy(true);
    setError("");
    setNotice("");

    try {
      const result = await apiRequest<{ code: string; expiresAt: number }>(
        "/api/pairing-codes",
        "POST",
        {},
      );
      setGeneratedPairingCode(result.code);
      setPairingExpiresAt(result.expiresAt);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Could not create a pairing code.");
    } finally {
      setPairingBusy(false);
    }
  };

  const handleSignOut = async () => {
    setBusy(true);
    setError("");
    stopLocalTracking();

    try {
      await apiRequest("/api/auth/logout", "POST", {});
      setUser(null);
      setDevices([]);
      setCurrentDeviceId("");
      setSelectedDeviceId("");
      setRememberSharing(false);
      setPassword("");
      setAuthMode("login");
      setNotice("");
      setActiveTab("devices");
      setGeneratedPairingCode("");
      setPairingExpiresAt(null);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Could not sign out.");
    } finally {
      setBusy(false);
    }
  };

  const handleRememberChange = async (remember: boolean) => {
    setRememberSharing(remember);
    if (!currentDeviceId) return;

    try {
      await saveSharingPreference(currentDeviceId, sharing, remember);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Could not update the remember setting.");
    }
  };

  const mapUrl = location
    ? `https://www.openstreetmap.org/?mlat=${location.latitude}&mlon=${location.longitude}#map=16/${location.latitude}/${location.longitude}`
    : undefined;

  return (
    <main className="app-shell">
      <header className="topbar">
        <a className="brand" href="#" aria-label="Beacon home">
          <span className="brand-mark" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none">
              <path d="M12 21s7-6.1 7-12a7 7 0 1 0-14 0c0 5.9 7 12 7 12Z" />
              <circle cx="12" cy="9" r="2.5" />
            </svg>
          </span>
          <span>beacon<span className="brand-dot">.</span></span>
        </a>
        <div className="topbar-right">
          <span className="demo-tag"><span /> LOCAL SERVER</span>
          {user && (
            <button className="avatar-button" onClick={handleSignOut} disabled={busy} title="Sign out">
              {user.email.slice(0, 1).toUpperCase()}
            </button>
          )}
        </div>
      </header>

      {user ? (
      <>
        <div className="demo-notice" role="note">
          <span className="notice-icon" aria-hidden="true">i</span>
          Each device must sign in and enable sharing. Location updates only while the app is open.
        </div>

        <section className="dashboard">
        <div className="page-heading">
          <div>
            <p className="eyebrow">YOUR SPACE</p>
            <h1>Device location</h1>
            <p className="page-subtitle">A little peace of mind, right where you need it.</p>
          </div>
          <div className={`connection-pill ${sharing ? "is-sharing" : ""}`}>
            <span />
            {sharing ? "Location sharing on" : "Sharing paused"}
          </div>
        </div>

        <nav className="dashboard-tabs" role="tablist" aria-label="Account devices">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "devices"}
              className={activeTab === "devices" ? "is-active" : ""}
              onClick={() => setActiveTab("devices")}
            >
              Devices
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "add"}
              className={activeTab === "add" ? "is-active" : ""}
              onClick={() => setActiveTab("add")}
            >
              Add device
            </button>
        </nav>

        {activeTab === "devices" && (
        <div className="dashboard-grid">
          <section className="map-card" aria-label="Location preview">
            <div className="map-topline">
              <span className="map-label"><span className="map-label-dot" /> LIVE LOCATION</span>
              <span className="map-secure">PRIVATE BY DESIGN</span>
            </div>

            <div className={`map-canvas ${location ? "has-location" : ""}`}>
              <div className="map-grid" />
              <svg className="map-roads" viewBox="0 0 800 520" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
                <path d="M-50 120 C100 170 130 40 270 85 S450 155 850 55" />
                <path d="M-30 380 C140 300 180 400 320 340 S530 270 850 355" />
                <path d="M190 -40 C160 100 280 150 245 270 S210 420 300 570" />
                <path d="M590 -40 C510 80 620 165 560 270 S570 430 660 570" />
                <path d="M-20 240 C170 220 260 250 420 220 S640 205 830 250" />
              </svg>
              <div className="map-park park-one" />
              <div className="map-park park-two" />
              {location ? (
                <div className="map-pin-wrap" aria-label={`Approximate location of ${selectedDevice?.name ?? "device"}`}>
                  <span className="map-pin-pulse" />
                  <span className="map-pin"><span /></span>
                  <span className="map-pin-caption">{selectedDevice?.name}</span>
                </div>
              ) : (
                <div className="map-empty">
                  <div className="map-empty-icon" aria-hidden="true">
                    <svg viewBox="0 0 24 24" fill="none">
                      <path d="M12 21s7-6.1 7-12a7 7 0 1 0-14 0c0 5.9 7 12 7 12Z" />
                      <circle cx="12" cy="9" r="2.5" />
                    </svg>
                  </div>
                  <strong>{selectedDevice ? "No location shared" : "Sign in to add a device"}</strong>
                  <span>{selectedDevice ? "This device has not shared a location" : "Each device signs in to this account"}</span>
                </div>
              )}
              <span className="map-credit">Illustrative map preview</span>
            </div>

            <div className="map-footer">
              <div className="map-footer-status">
                <span className={`status-icon ${selectedDevice?.isOnline ? "status-active" : ""}`}>
                  <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
                    <path d="M12 21s7-6.1 7-12a7 7 0 1 0-14 0c0 5.9 7 12 7 12Z" />
                    <circle cx="12" cy="9" r="2.5" />
                  </svg>
                </span>
                <div>
                  <strong>{selectedDevice?.name ?? "No device selected"}</strong>
                  <span>
                    {selectedDevice?.isOnline
                      ? location
                        ? `Sharing now · ±${Math.round(location.accuracy)} m`
                        : "Sharing enabled · waiting for location"
                      : location
                        ? `Last seen ${location.updatedAt.toLocaleTimeString()}`
                        : "Not sharing a location"}
                  </span>
                </div>
              </div>
              {mapUrl && (
                <a className="map-link" href={mapUrl} target="_blank" rel="noreferrer">
                  Open map <span aria-hidden="true">↗</span>
                </a>
              )}
            </div>
          </section>

          <aside className="side-column">
            <section className="device-card">
              <div className="card-heading">
                <div>
                  <p className="eyebrow">THIS DEVICE</p>
                  <h2>{currentDevice?.name ?? "Device sign-in"}</h2>
                </div>
                <span className="device-icon" aria-hidden="true">
                  <svg viewBox="0 0 24 24" fill="none">
                    <rect x="6.5" y="2.5" width="11" height="19" rx="2.3" />
                    <path d="M10 5h4M11 18.5h2" />
                  </svg>
                </span>
              </div>

              <div className="device-detail">
                <span className="detail-label">Account</span>
                <span className="detail-value account-value">{user.email}</span>
              </div>
              <button
                type="button"
                className={`location-button ${sharing ? "stop-button" : ""}`}
                onClick={() => sharing ? void stopSharing(false) : void startSharing()}
                disabled={busy}
              >
                {sharing ? "Stop sharing location" : "Share this device's location"}
              </button>
              {(sharing || rememberSharing || currentDevice?.sharingEnabled) && (
                <label className="remember-sharing">
                  <input
                    type="checkbox"
                    checked={rememberSharing}
                    onChange={(event) => void handleRememberChange(event.target.checked)}
                  />
                  <span>Resume sharing when I reopen this app</span>
                </label>
              )}
              <p className="permission-note">
                Location is sent to this server only while sharing is on. Stop at any time.
              </p>

              {notice && <p className="info-message" role="status">{notice}</p>}
              {error && <p className="error-message" role="alert">{error}</p>}
            </section>

            {user && (
              <section className="registered-devices-card">
                <div className="registered-heading">
                  <div>
                    <p className="eyebrow">YOUR ACCOUNT</p>
                    <h2>Devices</h2>
                  </div>
                  <span className="device-count">{devices.length}</span>
                </div>
                {devices.length ? (
                  <ul className="registered-device-list">
                    {devices.map((device) => (
                      <li key={device.id}>
                        <button
                          type="button"
                          className={`registered-device ${selectedDeviceId === device.id ? "is-selected" : ""}`}
                          onClick={() => setSelectedDeviceId(device.id)}
                        >
                          <span className={`device-online-dot ${device.isOnline ? "is-online" : ""}`} />
                          <span className="registered-device-copy">
                            <strong>{device.name}{device.isCurrent ? " · This device" : ""}</strong>
                            <span>
                              {device.isOnline
                                ? "Sharing live"
                                : device.updatedAt
                                  ? `Last seen ${new Date(device.updatedAt).toLocaleString()}`
                                  : "Not sharing"}
                            </span>
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="empty-devices">Sign in on another device to add it to this account.</p>
                )}
              </section>
            )}

            <section className="recovery-card">
              <p className="eyebrow">FIND MY PHONE</p>
              <h2>Latest device location</h2>
              <p className="recovery-copy">
                Select a device above to see its latest GPS location received by this account.
              </p>
              {selectedDevice ? (
                <>
                  <div className="last-location-panel" aria-live="polite">
                    <strong>{selectedDevice.name}</strong>
                    {location ? (
                      <>
                        <span className="last-location-coordinates">
                          {location.latitude.toFixed(5)}, {location.longitude.toFixed(5)}
                        </span>
                        <span className="last-location-time">
                          {selectedDevice.isOnline ? "Latest GPS ping" : "Last GPS ping"}{" "}
                          {location.updatedAt.toLocaleString()} · ±{Math.round(location.accuracy)} m
                        </span>
                        {mapUrl && (
                          <a className="map-link" href={mapUrl} target="_blank" rel="noreferrer">
                            View location on map <span aria-hidden="true">↗</span>
                          </a>
                        )}
                      </>
                    ) : (
                      <span className="last-location-time">
                        {selectedDevice.sharingEnabled
                          ? "Waiting for this device to send its first location."
                          : "No location has been shared from this device yet."}
                      </span>
                    )}
                  </div>
                  {selectedDevice.isCurrent ? (
                    <>
                      <button
                        type="button"
                        className={`location-button ${sharing ? "stop-button" : ""}`}
                        onClick={() => sharing
                          ? void stopSharing(false, currentDeviceId)
                          : void startSharing(currentDeviceId, true)}
                        disabled={busy}
                      >
                        {sharing ? "Turn off location service" : "Start location service"}
                      </button>
                      <p className="recovery-footnote">
                        Starting asks for this device&apos;s location permission and opts in to resume sharing
                        when Beacon is reopened. Tracking is active while the app is open; browsers may pause
                        location updates in the background. Turn it off manually at any time.
                      </p>
                    </>
                  ) : (
                    <p className="recovery-footnote">
                      Location sharing can only be started on the device itself. Open Beacon on{" "}
                      {selectedDevice.name} and enable sharing there.
                    </p>
                  )}
                </>
              ) : (
                <div className="imei-notice">
                  <strong>No device selected</strong>
                  <span>Select a device from your account list to view its latest available location.</span>
                </div>
              )}
            </section>

            <section className="privacy-card">
              <span className="privacy-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24" fill="none">
                  <path d="M12 22s8-4 8-11V5l-8-3-8 3v6c0 7 8 11 8 11Z" />
                  <path d="m9 12 2 2 4-4" />
                </svg>
              </span>
              <div>
                <strong>Latest location only</strong>
                <p>The server replaces each device's previous location; it does not keep a location history.</p>
              </div>
            </section>
          </aside>
        </div>
        )}

        {user && activeTab === "add" && (
          <section className="add-device-panel" role="tabpanel">
            <div className="add-device-card">
              <span className="add-device-icon" aria-hidden="true">+</span>
              <p className="eyebrow">ADD TO YOUR ACCOUNT</p>
              <h2>Add another device</h2>
              <p className="add-device-copy">
                Choose how the device will join this account. Sharing remains off until enabled on that device.
              </p>
              <div className="add-method-options" role="tablist" aria-label="Choose an add-device method">
                <button
                  type="button"
                  role="tab"
                  aria-selected={addDeviceMethod === "manual"}
                  className={addDeviceMethod === "manual" ? "is-active" : ""}
                  onClick={() => setAddDeviceMethod("manual")}
                >
                  Add manually
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={addDeviceMethod === "code"}
                  className={addDeviceMethod === "code" ? "is-active" : ""}
                  onClick={() => setAddDeviceMethod("code")}
                >
                  Use one-time code
                </button>
              </div>

              {addDeviceMethod === "manual" ? (
                <div className="add-method-panel" role="tabpanel">
                  <h3>Add manually</h3>
                  <p>
                    On the device you want to add, open Beacon and sign in with this account&apos;s email
                    and password. The device will be added to this account automatically.
                  </p>
                  <p className="pairing-instructions">
                    The device owner must still allow location access and enable sharing on that device.
                  </p>
                </div>
              ) : (
                <div className="add-method-panel" role="tabpanel">
                  <h3>Use a one-time code</h3>
                  <p>
                    Generate a code here, then enter it from the target device&apos;s Add device screen.
                    Codes expire after 10 minutes and can only be used once.
                  </p>
                  <button
                    type="button"
                    className="location-button"
                    onClick={() => void createPairingCode()}
                    disabled={pairingBusy}
                  >
                    {pairingBusy ? "Creating code..." : generatedPairingCode ? "Create a new code" : "Generate pairing code"}
                  </button>
                  {generatedPairingCode && pairingExpiresAt && (
                    <div className="pairing-code-display" aria-live="polite">
                      <span>{generatedPairingCode}</span>
                      <small>Expires at {new Date(pairingExpiresAt).toLocaleTimeString()}</small>
                    </div>
                  )}
                  <p className="pairing-instructions">
                    On the target device, select “Add device with a one-time code” on the sign-in screen
                    and enter this code there.
                  </p>
                </div>
              )}
              {error && <p className="error-message" role="alert">{error}</p>}
            </div>
          </section>
        )}

        <footer className="app-footer">
          <span>BEACON <span className="footer-divider">/</span> DEVICE COMPANION</span>
          <span>Each device controls its own location sharing.</span>
        </footer>
        </section>
      </>
      ) : (
        <section className="auth-page">
          <div className="auth-intro">
            <p className="eyebrow">YOUR DEVICES, TOGETHER</p>
            <h1>Sign in to your account</h1>
            <p>Enter your account details to see the devices saved to your account.</p>
          </div>
          <section className="auth-card" aria-label="Account sign in">
            {!sessionChecked ? (
              <p className="auth-status" role="status">Checking your saved session...</p>
            ) : (
              <>
                <div className="auth-card-heading">
                  <p className="eyebrow">{authMode === "pair" ? "ADD A DEVICE" : "ACCOUNT ACCESS"}</p>
                  <h2>{authMode === "register" ? "Create your account" : authMode === "pair" ? "Add device" : "Welcome back"}</h2>
                </div>
                <form className="signin-form" onSubmit={handleAuth}>
                  {authMode === "pair" ? (
                    <>
                      <label htmlFor="pairing-code">One-time pairing code</label>
                      <input
                        id="pairing-code"
                        type="text"
                        inputMode="numeric"
                        autoComplete="one-time-code"
                        pattern="[0-9]{8}"
                        maxLength={8}
                        placeholder="8-digit code"
                        required
                        value={pairingCode}
                        onChange={(event) => setPairingCode(event.target.value)}
                        disabled={busy}
                      />
                    </>
                  ) : (
                    <>
                      <label htmlFor="account-email">Account email</label>
                      <input
                        id="account-email"
                        type="email"
                        autoComplete="email"
                        placeholder="you@example.com"
                        required
                        value={email}
                        onChange={(event) => setEmail(event.target.value)}
                        disabled={busy}
                      />
                      <label htmlFor="account-password">Password</label>
                      <input
                        id="account-password"
                        type="password"
                        autoComplete={authMode === "register" ? "new-password" : "current-password"}
                        minLength={12}
                        maxLength={128}
                        required
                        value={password}
                        onChange={(event) => setPassword(event.target.value)}
                        disabled={busy}
                      />
                    </>
                  )}
                  <button type="submit" className="location-button" disabled={busy}>
                    {busy ? "Connecting..." : authMode === "register"
                      ? "Create account"
                      : authMode === "pair" ? "Add device" : "Sign in"}
                  </button>
                </form>
                <div className="auth-options">
                  {authMode === "pair" ? (
                    <button
                      type="button"
                      className="auth-mode-button"
                      onClick={() => setAuthMode("login")}
                      disabled={busy}
                    >
                      Sign in with email instead
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="auth-mode-button"
                        onClick={() => setAuthMode(authMode === "login" ? "register" : "login")}
                        disabled={busy}
                      >
                        {authMode === "login" ? "New here? Create an account" : "Already have an account? Sign in"}
                      </button>
                      {authMode === "login" && (
                        <button
                          type="button"
                          className="auth-mode-button"
                          onClick={() => setAuthMode("pair")}
                          disabled={busy}
                        >
                          Add device with a one-time code
                        </button>
                      )}
                    </>
                  )}
                </div>
                <p className="signin-hint">
                  {authMode === "pair"
                    ? "Pairing adds this device to your account. Location sharing remains off until enabled."
                    : "Each device added to your account will appear in your device dashboard after sign-in."}
                </p>
              </>
            )}
            {error && <p className="error-message" role="alert">{error}</p>}
          </section>
        </section>
      )}
    </main>
  );
}
