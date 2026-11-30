import { computeGeofenceDistanceMeters, deriveClassroomPin } from './crypto.ts';

export interface GeolocationSampleInput {
  latitude: number;
  longitude: number;
  accuracy?: number | null;
  altitude?: number | null;
  altitudeAccuracy?: number | null;
  speed?: number | null;
  heading?: number | null;
  timestamp?: number | null;
}

export interface ClientSecuritySignalsInput {
  geolocationTampered?: boolean;
  networkType?: string | null;
  effectiveType?: string | null;
  webrtcPublicIps?: string[];
  webrtcHasRelay?: boolean;
  timezone?: string | null;
  timezoneOffsetMinutes?: number | null;
}

export interface IpGeoInfo {
  ip: string;
  isPrivateOrLocal: boolean;
  city: string | null;
  region: string | null;
  country: string | null;
  latitude: number | null;
  longitude: number | null;
  distanceKm: number | null;
  isp: string | null;
  org: string | null;
  isVpnOrDatacenter: boolean;
  vpnReason: string | null;
}

export interface LocationSecurityResult {
  allowed: boolean;
  httpStatus: number;
  code?:
    | 'LOCATION_REQUIRED'
    | 'OUTSIDE_GEOFENCE'
    | 'LOCATION_SPOOF_DETECTED'
    | 'VPN_OR_PROXY_DETECTED'
    | 'IP_GEOLOCATION_MISMATCH'
    | 'CAMPUS_NETWORK_REQUIRED'
    | 'CLASSROOM_PIN_REQUIRED';
  error?: string;
  distanceMeters: number | null;
  ipInfo: IpGeoInfo;
  spoofReason?: string;
}

const PIN_STEP_SECONDS = 30;
const PIN_GRACE_SECONDS = 10;

export function getCurrentClassroomPinInfo(nowMs = Date.now()): {
  pin: string;
  previousPin: string;
  expiresInSeconds: number;
  validWindowSeconds: number;
} {
  const totalSec = Math.floor(nowMs / 1000);
  const stepIndex = Math.floor(totalSec / PIN_STEP_SECONDS);
  const elapsedInStep = totalSec % PIN_STEP_SECONDS;
  return {
    pin: deriveClassroomPin(stepIndex),
    previousPin: deriveClassroomPin(stepIndex - 1),
    expiresInSeconds: PIN_STEP_SECONDS - elapsedInStep,
    validWindowSeconds: PIN_STEP_SECONDS,
  };
}

export function verifyClassroomPin(submittedPin: string | null | undefined, nowMs = Date.now()): boolean {
  const normalized = String(submittedPin || '').trim();
  if (!/^\d{6}$/.test(normalized)) return false;
  const totalSec = Math.floor(nowMs / 1000);
  const stepIndex = Math.floor(totalSec / PIN_STEP_SECONDS);
  const elapsedInStep = totalSec % PIN_STEP_SECONDS;

  if (normalized === deriveClassroomPin(stepIndex)) return true;
  if (elapsedInStep <= PIN_GRACE_SECONDS && normalized === deriveClassroomPin(stepIndex - 1)) {
    return true;
  }
  return false;
}

interface LocationObservation {
  latitude: number;
  longitude: number;
  timestamp: number;
}

const studentLocationHistory = new Map<string, LocationObservation>();
const ipLocationHistory = new Map<string, LocationObservation>();

export function clearLocationHistoryForTests(): void {
  studentLocationHistory.clear();
  ipLocationHistory.clear();
}

function recordObservation(map: Map<string, LocationObservation>, key: string, obs: LocationObservation) {
  if (map.size >= 5000) {
    const oldest = map.keys().next().value;
    if (oldest) map.delete(oldest);
  }
  map.set(key, obs);
}

export function isPrivateOrLocalIp(rawIp: string | undefined | null): boolean {
  const ip = String(rawIp || '').trim().replace(/^::ffff:/i, '');
  if (!ip || ip === 'unknown' || ip === '::1' || ip === '127.0.0.1' || ip.startsWith('127.')) {
    return true;
  }
  if (ip.startsWith('10.') || ip.startsWith('192.168.') || ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('fe80:')) {
    return true;
  }
  if (ip.startsWith('172.')) {
    const secondOctet = Number(ip.split('.')[1]);
    if (secondOctet >= 16 && secondOctet <= 31) return true;
  }
  if (ip.startsWith('100.')) {
    const secondOctet = Number(ip.split('.')[1]);
    if (secondOctet >= 64 && secondOctet <= 127) return true;
  }
  return false;
}

function normalizeIp(rawIp: string | undefined | null): string {
  return String(rawIp || '').trim().replace(/^::ffff:/i, '');
}

export function matchesAllowedIpPattern(clientIp: string, allowedList: string[]): boolean {
  const normalizedClient = normalizeIp(clientIp);
  if (!normalizedClient) return false;
  return allowedList.some((entry) => {
    const pattern = normalizeIp(entry);
    if (!pattern) return false;
    if (pattern.endsWith('*')) {
      return normalizedClient.startsWith(pattern.slice(0, -1));
    }
    return normalizedClient === pattern;
  });
}

const VPN_DATACENTER_PATTERNS: Array<{ pattern: RegExp; label: string }> = [
  {
    pattern:
      /\b(nordvpn|expressvpn|surfshark|proton\s?vpn|proton\s?ag|mullvad|cyberghost|windscribe|tunnelbear|ipvanish|vyprvpn|private internet access|hotspot shield|anchorfree|psiphon|hide\.me|opera\s?vpn|turbo\s?vpn|super\s?vpn|thunder\s?vpn|hola|urban\s?vpn|snap\s?vpn|tomato\s?vpn|betternet|hideman|astrill|purevpn|torguard|privado|airvpn|ovpn|strongvpn|hidemyass|ultrasurf|lantern|adguard\s?vpn|mozilla\s?vpn|google\s?one\s?vpn|icloud\s?private\s?relay|apple\s?relay)\b/i,
    label: 'Commercial / Mobile VPN provider',
  },
  {
    pattern: /\b(cloudflare\s?warp|cloudflarenet|warp\+|tailscale|zerotier|wireguard|openvpn|zscaler|netskope|cato\s?networks)\b/i,
    label: 'VPN / WARP / Encrypted tunnel relay',
  },
  { pattern: /\b(tor\s?exit|tor\s?relay|tails)\b/i, label: 'Tor exit/relay node' },
  {
    pattern:
      /\b(bright\s?data|luminati|oxylabs|smartproxy|soax|packetstream|netnut|iproyal)\b/i,
    label: 'Commercial proxy network',
  },
  {
    pattern:
      /\b(amazon\.com|amazon\s?web\s?services|aws|ec2|google\s?cloud|gcp|microsoft\s?azure|oracle\s?cloud|digitalocean|hetzner|ovh\s?(sas|cloud)?|linode|akamai\s?connected\s?cloud|vultr|contabo|leaseweb|scaleway|upcloud|kamatera|frantech|buyvm|njalla|alibaba\s?cloud|tencent\s?cloud|huawei\s?cloud|m247|choopa|zenlayer|packethub|datacamp|cdn77|tzulo|quadranet|serverstack|g-?core)\b/i,
    label: 'Cloud/VPS datacenter proxy',
  },
  {
    pattern: /\b(vpn|proxy|colocation|datacenter|data\s?center|virtual\s?private\s?network)\b/i,
    label: 'VPN/Proxy network',
  },
];

export function classifyVpnOrDatacenterNetwork(
  isp: string | null | undefined,
  org: string | null | undefined,
  domain?: string | null,
  asnName?: string | null
): { isVpnOrDatacenter: boolean; reason: string | null } {
  const combined = [isp, org, domain, asnName].filter(Boolean).join(' ').trim();
  if (!combined) {
    return { isVpnOrDatacenter: false, reason: null };
  }
  for (const rule of VPN_DATACENTER_PATTERNS) {
    if (rule.pattern.test(combined)) {
      return {
        isVpnOrDatacenter: true,
        reason: `${rule.label} (${org || isp || domain || asnName})`,
      };
    }
  }
  return { isVpnOrDatacenter: false, reason: null };
}

interface CachedGeoEntry {
  expiresAt: number;
  city: string | null;
  region: string | null;
  country: string | null;
  latitude: number | null;
  longitude: number | null;
  isp: string | null;
  org: string | null;
  isVpnOrDatacenter: boolean;
  vpnReason: string | null;
}

const geoIpCache = new Map<string, CachedGeoEntry>();

export async function lookupIpGeoLocation(
  rawIp: string | undefined | null,
  campusLat: number,
  campusLng: number
): Promise<IpGeoInfo> {
  const ip = normalizeIp(rawIp);
  if (isPrivateOrLocalIp(ip)) {
    return {
      ip: ip || 'unknown',
      isPrivateOrLocal: true,
      city: null,
      region: null,
      country: null,
      latitude: null,
      longitude: null,
      distanceKm: null,
      isp: null,
      org: null,
      isVpnOrDatacenter: false,
      vpnReason: null,
    };
  }

  const now = Date.now();
  const cached = geoIpCache.get(ip);
  if (cached && cached.expiresAt > now) {
    const distanceKm =
      cached.latitude !== null && cached.longitude !== null
        ? Math.round((computeGeofenceDistanceMeters(cached.latitude, cached.longitude, campusLat, campusLng) / 1000) * 10) / 10
        : null;
    return {
      ip,
      isPrivateOrLocal: false,
      city: cached.city,
      region: cached.region,
      country: cached.country,
      latitude: cached.latitude,
      longitude: cached.longitude,
      distanceKm,
      isp: cached.isp,
      org: cached.org,
      isVpnOrDatacenter: cached.isVpnOrDatacenter,
      vpnReason: cached.vpnReason,
    };
  }

  try {
    const fetchIpWho = async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1400);
      try {
        const resp = await fetch(`https://ipwho.is/${encodeURIComponent(ip)}`, {
          signal: controller.signal,
        });
        if (!resp.ok) return null;
        return (await resp.json()) as {
          success?: boolean;
          city?: string;
          region?: string;
          country?: string;
          latitude?: number;
          longitude?: number;
          connection?: {
            isp?: string;
            org?: string;
            domain?: string;
          };
          security?: {
            anonymous?: boolean;
            proxy?: boolean;
            vpn?: boolean;
            tor?: boolean;
            hosting?: boolean;
          };
        };
      } finally {
        clearTimeout(timer);
      }
    };

    const fetchIpApi = async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1400);
      try {
        const resp = await fetch(
          `http://ip-api.com/json/${encodeURIComponent(ip)}?fields=status,country,regionName,city,lat,lon,isp,org,as,proxy,hosting,mobile`,
          { signal: controller.signal }
        );
        if (!resp.ok) return null;
        return (await resp.json()) as {
          status?: string;
          country?: string;
          regionName?: string;
          city?: string;
          lat?: number;
          lon?: number;
          isp?: string;
          org?: string;
          as?: string;
          proxy?: boolean;
          hosting?: boolean;
          mobile?: boolean;
        };
      } finally {
        clearTimeout(timer);
      }
    };

    const [whoRes, ipApiRes] = await Promise.allSettled([fetchIpWho(), fetchIpApi()]);
    const who = whoRes.status === 'fulfilled' ? whoRes.value : null;
    const ipApi = ipApiRes.status === 'fulfilled' && ipApiRes.value?.status === 'success' ? ipApiRes.value : null;

    const lat =
      who?.success !== false && typeof who?.latitude === 'number'
        ? who.latitude
        : typeof ipApi?.lat === 'number'
          ? ipApi.lat
          : null;
    const lng =
      who?.success !== false && typeof who?.longitude === 'number'
        ? who.longitude
        : typeof ipApi?.lon === 'number'
          ? ipApi.lon
          : null;

    const isp = who?.connection?.isp || ipApi?.isp || null;
    const org = who?.connection?.org || ipApi?.org || null;
    const domain = who?.connection?.domain || null;
    const asnName = ipApi?.as || null;

    const patternCheck = classifyVpnOrDatacenterNetwork(isp, org, domain, asnName);
    const providerFlaggedVpn =
      Boolean(who?.security?.vpn) ||
      Boolean(who?.security?.proxy) ||
      Boolean(who?.security?.tor) ||
      Boolean(who?.security?.anonymous) ||
      Boolean(who?.security?.hosting) ||
      Boolean(ipApi?.proxy) ||
      Boolean(ipApi?.hosting);

    const isVpnOrDatacenter = patternCheck.isVpnOrDatacenter || providerFlaggedVpn;
    const vpnReason =
      patternCheck.reason ||
      (ipApi?.proxy || who?.security?.vpn || who?.security?.proxy
        ? `Anonymous VPN/Proxy network (${org || isp || ip})`
        : ipApi?.hosting || who?.security?.hosting
          ? `Hosting/Datacenter proxy IP (${org || isp || ip})`
          : null);

    if (lat !== null && lng !== null || isVpnOrDatacenter || isp || org) {
      const entry: CachedGeoEntry = {
        expiresAt: now + 6 * 60 * 60 * 1000,
        city: who?.city || ipApi?.city || null,
        region: who?.region || ipApi?.regionName || null,
        country: who?.country || ipApi?.country || null,
        latitude: lat,
        longitude: lng,
        isp,
        org,
        isVpnOrDatacenter,
        vpnReason,
      };
      if (geoIpCache.size >= 2000) {
        const oldest = geoIpCache.keys().next().value;
        if (oldest) geoIpCache.delete(oldest);
      }
      geoIpCache.set(ip, entry);
      const distanceKm =
        lat !== null && lng !== null
          ? Math.round((computeGeofenceDistanceMeters(lat, lng, campusLat, campusLng) / 1000) * 10) / 10
          : null;
      return {
        ip,
        isPrivateOrLocal: false,
        city: entry.city,
        region: entry.region,
        country: entry.country,
        latitude: entry.latitude,
        longitude: entry.longitude,
        distanceKm,
        isp: entry.isp,
        org: entry.org,
        isVpnOrDatacenter: entry.isVpnOrDatacenter,
        vpnReason: entry.vpnReason,
      };
    }
  } catch {
    // Fail-open when offline or external GeoIP endpoints are unreachable
  }

  return {
    ip,
    isPrivateOrLocal: false,
    city: null,
    region: null,
    country: null,
    latitude: null,
    longitude: null,
    distanceKm: null,
    isp: null,
    org: null,
    isVpnOrDatacenter: false,
    vpnReason: null,
  };
}

export function detectMockGpsTelemetry(
  samples: GeolocationSampleInput[] | undefined,
  nowMs = Date.now()
): { spoofed: boolean; reason?: string } {
  if (!samples || samples.length === 0) {
    return { spoofed: false };
  }

  for (const s of samples) {
    if (!Number.isFinite(s.latitude) || !Number.isFinite(s.longitude)) {
      return {
        spoofed: true,
        reason: 'Invalid GPS coordinates reported (location spoofing detected).',
      };
    }
    if (Number.isInteger(s.latitude) || Number.isInteger(s.longitude)) {
      return {
        spoofed: true,
        reason: 'Synthetic integer GPS coordinates detected (Mock Location / Fake GPS app detected).',
      };
    }

    if (s.accuracy !== undefined && s.accuracy !== null) {
      if (!Number.isFinite(s.accuracy) || s.accuracy <= 0) {
        return {
          spoofed: true,
          reason: 'Synthetic zero/invalid GPS accuracy reported (mock GPS provider detected).',
        };
      }
      if (s.accuracy > 2500) {
        return {
          spoofed: true,
          reason: `GPS accuracy too coarse (±${Math.round(s.accuracy)}m > 2500m). Disable mock/low-accuracy fallback and use live GPS.`,
        };
      }
    }

    if (s.speed !== undefined && s.speed !== null && s.speed < 0) {
      return {
        spoofed: true,
        reason: 'Invalid negative GPS speed reported (mock GPS telemetry detected).',
      };
    }

    if (s.heading !== undefined && s.heading !== null && (s.heading < 0 || s.heading > 360)) {
      return {
        spoofed: true,
        reason: 'Invalid GPS heading reported (mock GPS telemetry detected).',
      };
    }

    if (s.timestamp !== undefined && s.timestamp !== null) {
      const skewMs = Math.abs(nowMs - s.timestamp);
      if (skewMs > 120_000) {
        return {
          spoofed: true,
          reason: 'Stale or tampered GPS timestamp detected. Refresh GPS and try again.',
        };
      }
    }

    // Android Fake GPS / Mock Location apps typically inject exact numeric zeros:
    // altitude: 0, altitudeAccuracy: null/0, speed: 0, heading: 0 (real desktops return null; real phones return null speed/bearing or real elevation).
    const hasMockZeroBundle =
      s.altitude === 0 &&
      (s.altitudeAccuracy === null || s.altitudeAccuracy === undefined || s.altitudeAccuracy === 0) &&
      s.speed === 0 &&
      s.heading === 0;
    if (hasMockZeroBundle) {
      return {
        spoofed: true,
        reason: 'Mock GPS telemetry signature detected (synthetic zero altitude/speed/heading). Turn off Fake GPS / Mock Location apps.',
      };
    }

    // Android Location.setVerticalAccuracyMeters(0) + setAltitude(0)
    if (s.altitude === 0 && s.altitudeAccuracy === 0) {
      return {
        spoofed: true,
        reason: 'Mock GPS elevation signature detected (altitude 0 / vertical accuracy 0). Turn off Fake GPS / location-changing apps.',
      };
    }

    // Fake GPS / Mock Location apps commonly hardcode altitude: 0 with synthetic tight accuracy <= 5m
    if (s.altitude === 0 && s.accuracy !== undefined && s.accuracy !== null && s.accuracy <= 5) {
      return {
        spoofed: true,
        reason: 'Mock GPS elevation and synthetic accuracy detected. Turn off Fake GPS / location-changing apps.',
      };
    }

    // Fake GPS apps frequently inject fixed accuracy <= 10m alongside exact numeric speed: 0 & heading: 0
    if (
      s.speed === 0 &&
      s.heading === 0 &&
      s.accuracy !== undefined &&
      s.accuracy !== null &&
      s.accuracy <= 10
    ) {
      return {
        spoofed: true,
        reason: 'Synthetic mock-provider GPS bundle detected (fixed accuracy with zero speed & bearing). Turn off Fake GPS / location-changing apps.',
      };
    }
  }

  // Check mid-capture teleportation across multi-sample bursts
  for (let i = 1; i < samples.length; i++) {
    const prev = samples[i - 1];
    const curr = samples[i];
    const jumpM = computeGeofenceDistanceMeters(
      prev.latitude,
      prev.longitude,
      curr.latitude,
      curr.longitude
    );
    const dtSec =
      prev.timestamp && curr.timestamp ? Math.max(0.5, Math.abs(curr.timestamp - prev.timestamp) / 1000) : 2;
    if (jumpM > 200 && jumpM / dtSec > 50) {
      return {
        spoofed: true,
        reason: `Unstable/teleported GPS burst detected (${Math.round(jumpM)}m jump in ${dtSec.toFixed(1)}s).`,
      };
    }
  }

  return { spoofed: false };
}

function isIndiaCoordinate(lat: number, lng: number): boolean {
  return lat >= 6 && lat <= 38 && lng >= 68 && lng <= 98;
}

function isIndiaCountry(country: string | null): boolean {
  if (!country) return true;
  const norm = country.trim().toLowerCase();
  return norm === 'india' || norm === 'in';
}

function isIndiaDeviceTimezone(timezone?: string | null, offsetMinutes?: number | null): boolean {
  const tz = String(timezone || '').trim().toLowerCase();
  if (tz === 'asia/kolkata' || tz === 'asia/calcutta') return true;
  if (typeof offsetMinutes === 'number' && offsetMinutes === -330) return true;
  return false;
}

async function evaluateSharedVpnAndSpoofSignals(params: {
  ipInfo: IpGeoInfo;
  signals?: ClientSecuritySignalsInput;
  geolocationSamples?: GeolocationSampleInput[];
  campusLatitude: number;
  campusLongitude: number;
  isExplicitlyAllowlisted: boolean;
  nowMs: number;
}): Promise<LocationSecurityResult | null> {
  const { ipInfo, signals, isExplicitlyAllowlisted, nowMs } = params;

  if (signals?.networkType && signals.networkType.trim().toLowerCase() === 'vpn') {
    return {
      allowed: false,
      httpStatus: 403,
      code: 'VPN_OR_PROXY_DETECTED',
      error:
        'Active VPN connection detected on your phone. Disconnect your VPN in device settings to access the SBIT website or mark attendance.',
      distanceMeters: null,
      ipInfo,
      spoofReason: 'Device reported active VPN network interface (navigator.connection.type=vpn)',
    };
  }

  if (signals?.geolocationTampered) {
    return {
      allowed: false,
      httpStatus: 403,
      code: 'LOCATION_SPOOF_DETECTED',
      error:
        'Location-changing app or tampered geolocation API detected. Disable Fake GPS / location spoofing apps or browser extensions to access the SBIT website.',
      distanceMeters: null,
      ipInfo,
      spoofReason: 'Browser navigator.geolocation API integrity check failed',
    };
  }

  if (ipInfo.isVpnOrDatacenter && !isExplicitlyAllowlisted) {
    return {
      allowed: false,
      httpStatus: 403,
      code: 'VPN_OR_PROXY_DETECTED',
      error: `VPN, proxy, or cloud datacenter network detected (${ipInfo.vpnReason || ipInfo.ip}). Disconnect your VPN/proxy and use your direct mobile data or campus Wi-Fi to access the website.`,
      distanceMeters: null,
      ipInfo,
      spoofReason: ipInfo.vpnReason || `VPN/Datacenter IP ${ipInfo.ip}`,
    };
  }

  // WebRTC split-tunnel / VPN leak verification across reported public candidate IPs
  const webrtcIps = Array.isArray(signals?.webrtcPublicIps)
    ? signals!.webrtcPublicIps.filter((candidate) => !isPrivateOrLocalIp(candidate)).slice(0, 3)
    : [];
  if (webrtcIps.length > 0 && !isExplicitlyAllowlisted) {
    for (const rtcIp of webrtcIps) {
      const rtcGeo = await lookupIpGeoLocation(rtcIp, params.campusLatitude, params.campusLongitude);
      if (rtcGeo.isVpnOrDatacenter) {
        return {
          allowed: false,
          httpStatus: 403,
          code: 'VPN_OR_PROXY_DETECTED',
          error: `VPN/proxy tunnel detected via device network check (${rtcGeo.vpnReason || rtcGeo.ip}). Disconnect your VPN and retry.`,
          distanceMeters: null,
          ipInfo,
          spoofReason: rtcGeo.vpnReason || `WebRTC VPN IP ${rtcGeo.ip}`,
        };
      }
      if (
        !ipInfo.isPrivateOrLocal &&
        ipInfo.latitude !== null &&
        ipInfo.longitude !== null &&
        rtcGeo.latitude !== null &&
        rtcGeo.longitude !== null
      ) {
        const rtcVsHttpMeters = computeGeofenceDistanceMeters(
          ipInfo.latitude,
          ipInfo.longitude,
          rtcGeo.latitude,
          rtcGeo.longitude
        );
        if (rtcVsHttpMeters > 150_000) {
          return {
            allowed: false,
            httpStatus: 403,
            code: 'VPN_OR_PROXY_DETECTED',
            error: `Split-tunnel VPN or proxy mismatch detected (${ipInfo.city || ipInfo.ip} vs ${rtcGeo.city || rtcGeo.ip}). Disable any VPN app and retry.`,
            distanceMeters: null,
            ipInfo,
            spoofReason: `WebRTC vs HTTP IP mismatch (${Math.round(rtcVsHttpMeters / 1000)} km apart)`,
          };
        }
      }
    }
  }

  // Device timezone IST (-330 / Asia/Kolkata) routing through non-India public IP indicates a VPN/proxy
  if (
    !ipInfo.isPrivateOrLocal &&
    !isExplicitlyAllowlisted &&
    isIndiaCoordinate(params.campusLatitude, params.campusLongitude) &&
    !isIndiaCountry(ipInfo.country) &&
    isIndiaDeviceTimezone(signals?.timezone, signals?.timezoneOffsetMinutes)
  ) {
    return {
      allowed: false,
      httpStatus: 403,
      code: 'VPN_OR_PROXY_DETECTED',
      error: `VPN or proxy detected: your device timezone is India (IST) while your network routes through ${ipInfo.country || ipInfo.ip}. Turn off your VPN to enter the website or mark attendance.`,
      distanceMeters: null,
      ipInfo,
      spoofReason: `IST device timezone with foreign IP (${ipInfo.country || ipInfo.ip})`,
    };
  }

  // Anti-Fake-GPS telemetry & GPS-vs-IP cross-region check whenever GPS samples are present
  if (params.geolocationSamples && params.geolocationSamples.length > 0) {
    const telemetryCheck = detectMockGpsTelemetry(params.geolocationSamples, nowMs);
    if (telemetryCheck.spoofed) {
      return {
        allowed: false,
        httpStatus: 403,
        code: 'LOCATION_SPOOF_DETECTED',
        error: telemetryCheck.reason || 'Mock GPS / fake location detected and blocked.',
        distanceMeters: null,
        ipInfo,
        spoofReason: telemetryCheck.reason,
      };
    }

    if (!ipInfo.isPrivateOrLocal && !isExplicitlyAllowlisted && ipInfo.latitude !== null && ipInfo.longitude !== null) {
      const latestSample = params.geolocationSamples[params.geolocationSamples.length - 1];
      const gpsVsIpMeters = computeGeofenceDistanceMeters(
        latestSample.latitude,
        latestSample.longitude,
        ipInfo.latitude,
        ipInfo.longitude
      );
      if (gpsVsIpMeters > 600_000) {
        return {
          allowed: false,
          httpStatus: 403,
          code: 'LOCATION_SPOOF_DETECTED',
          error: `Location-changing app or VPN mismatch detected (GPS location is ${Math.round(gpsVsIpMeters / 1000)} km away from your network ${ipInfo.city || ipInfo.country || ipInfo.ip}). Turn off VPN and Fake GPS apps to continue.`,
          distanceMeters: null,
          ipInfo,
          spoofReason: `GPS vs IP mismatch (${Math.round(gpsVsIpMeters / 1000)} km apart)`,
        };
      }
    }
  }

  return null;
}

export async function verifyWebsiteAccessSecurity(params: {
  clientIp: string | undefined;
  clientSecuritySignals?: ClientSecuritySignalsInput;
  geolocationSamples?: GeolocationSampleInput[];
  campusLatitude: number;
  campusLongitude: number;
  strictCampusNetworkMode?: string | null;
  allowedCampusPublicIps?: string[] | null;
  nowMs?: number;
}): Promise<LocationSecurityResult> {
  const nowMs = params.nowMs ?? Date.now();
  const ipInfo = await lookupIpGeoLocation(
    params.clientIp,
    params.campusLatitude,
    params.campusLongitude
  );
  const netMode = params.strictCampusNetworkMode || 'monitor';
  const allowedIps = params.allowedCampusPublicIps || [];
  const isExplicitlyAllowlisted =
    netMode === 'campus_wifi_ip' &&
    !ipInfo.isPrivateOrLocal &&
    matchesAllowedIpPattern(ipInfo.ip, allowedIps);

  const sharedFailure = await evaluateSharedVpnAndSpoofSignals({
    ipInfo,
    signals: params.clientSecuritySignals,
    geolocationSamples: params.geolocationSamples,
    campusLatitude: params.campusLatitude,
    campusLongitude: params.campusLongitude,
    isExplicitlyAllowlisted,
    nowMs,
  });
  if (sharedFailure) {
    return sharedFailure;
  }

  return {
    allowed: true,
    httpStatus: 200,
    distanceMeters: null,
    ipInfo,
  };
}

export async function verifyCampusLocationSecurity(params: {
  studentId: string;
  clientIp: string | undefined;
  locationVerificationEnabled: boolean;
  latitude: number | null | undefined;
  longitude: number | null | undefined;
  geolocationSamples?: GeolocationSampleInput[];
  clientSecuritySignals?: ClientSecuritySignalsInput;
  campusLatitude: number;
  campusLongitude: number;
  geofenceRadiusMeters: number;
  strictCampusNetworkMode?: string | null;
  maxIpDistanceKm?: number | null;
  allowedCampusPublicIps?: string[] | null;
  requireClassroomPin?: boolean | null;
  classroomPin?: string | null;
  nowMs?: number;
}): Promise<LocationSecurityResult> {
  const nowMs = params.nowMs ?? Date.now();
  const ipInfo = await lookupIpGeoLocation(
    params.clientIp,
    params.campusLatitude,
    params.campusLongitude
  );
  const signals = params.clientSecuritySignals;

  // 1. Rotating Classroom Presence PIN (if enabled by Super Admin; rotates every 30s)
  if (params.requireClassroomPin) {
    if (!verifyClassroomPin(params.classroomPin, nowMs)) {
      return {
        allowed: false,
        httpStatus: 403,
        code: 'CLASSROOM_PIN_REQUIRED',
        error:
          'Live 6-digit Classroom Presence Code is invalid or expired (rotates every 30s). Check the live code shown by your faculty/admin inside the classroom.',
        distanceMeters: null,
        ipInfo,
        spoofReason: 'Invalid or missing rotating classroom PIN',
      };
    }
  }

  // 2. Always-On Phone VPN / Proxy / WebRTC Leak & Tampered Geolocation Guard
  const netMode = params.strictCampusNetworkMode || 'monitor';
  const allowedIps = params.allowedCampusPublicIps || [];
  const isExplicitlyAllowlisted =
    netMode === 'campus_wifi_ip' &&
    !ipInfo.isPrivateOrLocal &&
    matchesAllowedIpPattern(ipInfo.ip, allowedIps);

  const sharedFailure = await evaluateSharedVpnAndSpoofSignals({
    ipInfo,
    signals,
    geolocationSamples: params.geolocationSamples,
    campusLatitude: params.campusLatitude,
    campusLongitude: params.campusLongitude,
    isExplicitlyAllowlisted,
    nowMs,
  });
  if (sharedFailure) {
    return sharedFailure;
  }

  if (netMode === 'campus_wifi_ip' && !ipInfo.isPrivateOrLocal) {
    if (!matchesAllowedIpPattern(ipInfo.ip, allowedIps)) {
      return {
        allowed: false,
        httpStatus: 403,
        code: 'CAMPUS_NETWORK_REQUIRED',
        error: `Attendance requires Campus Wi-Fi / trusted college network (your network IP ${ipInfo.ip} is outside campus IP allowlist).`,
        distanceMeters: null,
        ipInfo,
        spoofReason: `Client IP ${ipInfo.ip} not in campus allowlist`,
      };
    }
  } else if (netMode === 'ip_radius' && !ipInfo.isPrivateOrLocal && ipInfo.distanceKm !== null) {
    const maxKm = Math.max(5, params.maxIpDistanceKm ?? 60);
    if (ipInfo.distanceKm > maxKm) {
      return {
        allowed: false,
        httpStatus: 403,
        code: 'IP_GEOLOCATION_MISMATCH',
        error: `Network location mismatch: your internet IP (${ipInfo.city || ipInfo.ip}) resolves ~${ipInfo.distanceKm} km from campus (limit ${maxKm} km). Connect to campus Wi-Fi or disable remote VPN/proxy.`,
        distanceMeters: null,
        ipInfo,
        spoofReason: `IP distance ${ipInfo.distanceKm}km > limit ${maxKm}km`,
      };
    }
  }

  // Even in default monitor mode, block foreign VPNs or extreme cross-country Fake GPS mismatches
  if (
    params.locationVerificationEnabled &&
    !ipInfo.isPrivateOrLocal &&
    !isExplicitlyAllowlisted
  ) {
    if (isIndiaCoordinate(params.campusLatitude, params.campusLongitude) && !isIndiaCountry(ipInfo.country)) {
      return {
        allowed: false,
        httpStatus: 403,
        code: 'VPN_OR_PROXY_DETECTED',
        error: `Foreign network / VPN detected (${ipInfo.country || ipInfo.ip}). Turn off your VPN or private relay and mark attendance from your campus/local Indian network.`,
        distanceMeters: null,
        ipInfo,
        spoofReason: `Foreign IP country (${ipInfo.country}) for Indian campus`,
      };
    }
    if (ipInfo.distanceKm !== null && ipInfo.distanceKm > 380) {
      return {
        allowed: false,
        httpStatus: 403,
        code: 'LOCATION_SPOOF_DETECTED',
        error: `VPN or location-changing app suspected: your network IP (${ipInfo.city || ipInfo.ip}) is ~${ipInfo.distanceKm} km from campus. Disable VPN and Fake GPS apps to mark attendance.`,
        distanceMeters: null,
        ipInfo,
        spoofReason: `Remote IP ${ipInfo.distanceKm}km away (>380km anti-spoof cap)`,
      };
    }
  }

  if (!params.locationVerificationEnabled) {
    return {
      allowed: true,
      httpStatus: 200,
      distanceMeters: null,
      ipInfo,
    };
  }

  if (params.latitude == null || params.longitude == null) {
    return {
      allowed: false,
      httpStatus: 400,
      code: 'LOCATION_REQUIRED',
      error: 'Location permission is required by college policy to verify campus proximity.',
      distanceMeters: null,
      ipInfo,
    };
  }

  // 3. Anti-Fake-GPS Telemetry Inspection
  const telemetryCheck = detectMockGpsTelemetry(params.geolocationSamples, nowMs);
  if (telemetryCheck.spoofed) {
    return {
      allowed: false,
      httpStatus: 403,
      code: 'LOCATION_SPOOF_DETECTED',
      error: telemetryCheck.reason || 'Mock GPS / fake location detected and blocked.',
      distanceMeters: null,
      ipInfo,
      spoofReason: telemetryCheck.reason,
    };
  }

  // 4. Impossible Travel / Velocity Anomaly Detection across requests
  const prevStudentObs = studentLocationHistory.get(params.studentId);
  if (prevStudentObs) {
    const jumpM = computeGeofenceDistanceMeters(
      prevStudentObs.latitude,
      prevStudentObs.longitude,
      params.latitude,
      params.longitude
    );
    const elapsedHours = Math.max(1 / 3600, (nowMs - prevStudentObs.timestamp) / 3_600_000);
    const speedKmh = (jumpM / 1000) / elapsedHours;
    if (jumpM > 25_000 && speedKmh > 150) {
      return {
        allowed: false,
        httpStatus: 403,
        code: 'LOCATION_SPOOF_DETECTED',
        error: `Impossible location jump detected (${Math.round(jumpM / 1000)} km in ${Math.round(elapsedHours * 60)} min). Mock GPS / location spoofing is blocked.`,
        distanceMeters: null,
        ipInfo,
        spoofReason: `Student impossible travel ${Math.round(jumpM / 1000)}km at ${Math.round(speedKmh)}km/h`,
      };
    }
  }

  if (!ipInfo.isPrivateOrLocal && ipInfo.ip !== 'unknown') {
    const prevIpObs = ipLocationHistory.get(ipInfo.ip);
    if (prevIpObs) {
      const jumpM = computeGeofenceDistanceMeters(
        prevIpObs.latitude,
        prevIpObs.longitude,
        params.latitude,
        params.longitude
      );
      const elapsedHours = Math.max(1 / 3600, (nowMs - prevIpObs.timestamp) / 3_600_000);
      const speedKmh = (jumpM / 1000) / elapsedHours;
      if (jumpM > 25_000 && speedKmh > 150) {
        return {
          allowed: false,
          httpStatus: 403,
          code: 'LOCATION_SPOOF_DETECTED',
          error: `Impossible GPS jump from same network detected (${Math.round(jumpM / 1000)} km jump). Mock GPS spoofing blocked.`,
          distanceMeters: null,
          ipInfo,
          spoofReason: `IP impossible travel ${Math.round(jumpM / 1000)}km at ${Math.round(speedKmh)}km/h`,
        };
      }
    }
  }

  const distanceMeters = computeGeofenceDistanceMeters(
    params.latitude,
    params.longitude,
    params.campusLatitude,
    params.campusLongitude
  );
  if (distanceMeters > params.geofenceRadiusMeters) {
    if ((params.geolocationSamples && params.geolocationSamples.length > 0) || !ipInfo.isPrivateOrLocal) {
      const obs: LocationObservation = {
        latitude: params.latitude,
        longitude: params.longitude,
        timestamp: nowMs,
      };
      recordObservation(studentLocationHistory, params.studentId, obs);
      if (!ipInfo.isPrivateOrLocal && ipInfo.ip !== 'unknown') {
        recordObservation(ipLocationHistory, ipInfo.ip, obs);
      }
    }
    return {
      allowed: false,
      httpStatus: 403,
      code: 'OUTSIDE_GEOFENCE',
      error: `Outside campus geofence (${distanceMeters}m away; allowed radius is ${params.geofenceRadiusMeters}m). You may request a staff-assisted override.`,
      distanceMeters,
      ipInfo,
    };
  }

  const obs: LocationObservation = {
    latitude: params.latitude,
    longitude: params.longitude,
    timestamp: nowMs,
  };
  recordObservation(studentLocationHistory, params.studentId, obs);
  if (!ipInfo.isPrivateOrLocal && ipInfo.ip !== 'unknown') {
    recordObservation(ipLocationHistory, ipInfo.ip, obs);
  }

  return {
    allowed: true,
    httpStatus: 200,
    distanceMeters,
    ipInfo,
  };
}
