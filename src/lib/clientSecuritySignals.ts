export interface ClientSecuritySignals {
  geolocationTampered: boolean;
  networkType: string | null;
  effectiveType: string | null;
  webrtcPublicIps: string[];
  webrtcHasRelay: boolean;
  timezone: string | null;
  timezoneOffsetMinutes: number;
}

export interface PassiveGeoSample {
  latitude: number;
  longitude: number;
  accuracy: number | null;
  altitude: number | null;
  altitudeAccuracy: number | null;
  speed: number | null;
  heading: number | null;
  timestamp: number;
}

export interface SecurityBlockInfo {
  code: 'VPN_OR_PROXY_DETECTED' | 'LOCATION_SPOOF_DETECTED';
  message: string;
  detectedAt: number;
}

export function isBlockingSecurityCode(
  code: string | undefined | null
): code is SecurityBlockInfo['code'] {
  return code === 'VPN_OR_PROXY_DETECTED' || code === 'LOCATION_SPOOF_DETECTED';
}

const securityBlockListeners = new Set<(block: SecurityBlockInfo | null) => void>();
let activeSecurityBlock: SecurityBlockInfo | null = null;

export function getActiveSecurityBlock(): SecurityBlockInfo | null {
  return activeSecurityBlock;
}

export function reportSecurityBlock(info: SecurityBlockInfo): void {
  activeSecurityBlock = info;
  for (const listener of securityBlockListeners) {
    try {
      listener(info);
    } catch {
      // Ignore subscriber errors
    }
  }
}

export function clearSecurityBlock(): void {
  activeSecurityBlock = null;
  for (const listener of securityBlockListeners) {
    try {
      listener(null);
    } catch {
      // Ignore subscriber errors
    }
  }
}

export function subscribeSecurityBlock(
  listener: (block: SecurityBlockInfo | null) => void
): () => void {
  securityBlockListeners.add(listener);
  return () => {
    securityBlockListeners.delete(listener);
  };
}

interface NavigatorConnectionLike {
  type?: string;
  effectiveType?: string;
}

function isNativeFunction(fn: unknown): boolean {
  if (typeof fn !== 'function') return false;
  try {
    const src = Function.prototype.toString.call(fn);
    return src.includes('[native code]');
  } catch {
    return false;
  }
}

export function detectGeolocationTampering(): boolean {
  if (typeof navigator === 'undefined' || !navigator.geolocation) return false;
  try {
    // Location-changing scripts frequently define an own property on navigator to replace geolocation
    if (Object.getOwnPropertyDescriptor(navigator, 'geolocation')) {
      return true;
    }
    if (
      typeof Geolocation !== 'undefined' &&
      Geolocation.prototype &&
      (!isNativeFunction(Geolocation.prototype.getCurrentPosition) ||
        !isNativeFunction(Geolocation.prototype.watchPosition))
    ) {
      return true;
    }
    const geo = navigator.geolocation;
    if (!isNativeFunction(geo.getCurrentPosition) || !isNativeFunction(geo.watchPosition)) {
      return true;
    }
    const getOwn = Object.getOwnPropertyDescriptor(geo, 'getCurrentPosition');
    const watchOwn = Object.getOwnPropertyDescriptor(geo, 'watchPosition');
    if (getOwn || watchOwn) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function isPublicIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  return true;
}

async function gatherWebrtcPublicIps(timeoutMs = 750): Promise<{
  publicIps: string[];
  hasRelay: boolean;
}> {
  if (typeof window === 'undefined' || typeof RTCPeerConnection === 'undefined') {
    return { publicIps: [], hasRelay: false };
  }

  return new Promise((resolve) => {
    const ips = new Set<string>();
    let hasRelay = false;
    let settled = false;
    let pc: RTCPeerConnection | null = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      if (pc) {
        try {
          pc.onicecandidate = null;
          pc.close();
        } catch {
          // Ignore close errors
        }
      }
      resolve({ publicIps: Array.from(ips).slice(0, 3), hasRelay });
    };

    const timer = window.setTimeout(finish, timeoutMs);

    try {
      pc = new RTCPeerConnection({
        iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
      });
      pc.createDataChannel('sbit_net_check');
      pc.onicecandidate = (evt) => {
        if (!evt.candidate) {
          window.clearTimeout(timer);
          finish();
          return;
        }
        const cand = evt.candidate.candidate || '';
        if (/\btyp relay\b/i.test(cand)) {
          hasRelay = true;
        }
        const ipv4Match = cand.match(/\b(\d{1,3}(?:\.\d{1,3}){3})\b/);
        if (ipv4Match && isPublicIpv4(ipv4Match[1])) {
          ips.add(ipv4Match[1]);
        }
      };
      void pc
        .createOffer()
        .then((offer) => pc?.setLocalDescription(offer))
        .catch(() => {
          window.clearTimeout(timer);
          finish();
        });
    } catch {
      window.clearTimeout(timer);
      finish();
    }
  });
}

let cachedSignals: { at: number; value: ClientSecuritySignals } | null = null;

export async function collectClientSecuritySignals(forceRefresh = false): Promise<ClientSecuritySignals> {
  const now = Date.now();
  if (!forceRefresh && cachedSignals && now - cachedSignals.at < 8000) {
    const conn =
      typeof navigator !== 'undefined'
        ? ((navigator as unknown as { connection?: NavigatorConnectionLike }).connection ?? null)
        : null;
    return {
      ...cachedSignals.value,
      geolocationTampered: detectGeolocationTampering(),
      networkType: conn?.type ?? null,
      effectiveType: conn?.effectiveType ?? null,
    };
  }

  const conn =
    typeof navigator !== 'undefined'
      ? ((navigator as unknown as { connection?: NavigatorConnectionLike }).connection ?? null)
      : null;

  let timezone: string | null = null;
  try {
    timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || null;
  } catch {
    timezone = null;
  }

  const rtc = await gatherWebrtcPublicIps(750);
  const value: ClientSecuritySignals = {
    geolocationTampered: detectGeolocationTampering(),
    networkType: conn?.type ?? null,
    effectiveType: conn?.effectiveType ?? null,
    webrtcPublicIps: rtc.publicIps,
    webrtcHasRelay: rtc.hasRelay,
    timezone,
    timezoneOffsetMinutes: new Date().getTimezoneOffset(),
  };
  cachedSignals = { at: Date.now(), value };
  return value;
}

export async function sampleGeolocationIfPermitted(
  timeoutMs = 2200
): Promise<PassiveGeoSample[]> {
  if (typeof navigator === 'undefined' || !navigator.geolocation) return [];
  try {
    if (!navigator.permissions?.query) return [];
    const status = await navigator.permissions.query({ name: 'geolocation' });
    if (status.state !== 'granted') return [];
  } catch {
    return [];
  }

  return new Promise((resolve) => {
    let done = false;
    const timer = window.setTimeout(() => {
      if (done) return;
      done = true;
      resolve([]);
    }, timeoutMs);

    try {
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          if (done) return;
          done = true;
          window.clearTimeout(timer);
          resolve([
            {
              latitude: pos.coords.latitude,
              longitude: pos.coords.longitude,
              accuracy: Number.isFinite(pos.coords.accuracy) ? pos.coords.accuracy : null,
              altitude:
                typeof pos.coords.altitude === 'number' && Number.isFinite(pos.coords.altitude)
                  ? pos.coords.altitude
                  : null,
              altitudeAccuracy:
                typeof pos.coords.altitudeAccuracy === 'number' &&
                Number.isFinite(pos.coords.altitudeAccuracy)
                  ? pos.coords.altitudeAccuracy
                  : null,
              speed:
                typeof pos.coords.speed === 'number' && Number.isFinite(pos.coords.speed)
                  ? pos.coords.speed
                  : null,
              heading:
                typeof pos.coords.heading === 'number' && Number.isFinite(pos.coords.heading)
                  ? pos.coords.heading
                  : null,
              timestamp:
                typeof pos.timestamp === 'number' && Number.isFinite(pos.timestamp)
                  ? pos.timestamp
                  : Date.now(),
            },
          ]);
        },
        () => {
          if (done) return;
          done = true;
          window.clearTimeout(timer);
          resolve([]);
        },
        { enableHighAccuracy: true, timeout: Math.max(800, timeoutMs - 200), maximumAge: 0 }
      );
    } catch {
      if (!done) {
        done = true;
        window.clearTimeout(timer);
        resolve([]);
      }
    }
  });
}
