import crypto from 'node:crypto';
import { FIREBASE_PROJECT_ID } from '../lib/firebase-admin.ts';

const BIOMETRIC_SECRET_INPUT =
  process.env.BIOMETRIC_ENCRYPTION_KEY ||
  `${process.env.SQL_PASSWORD || 'sbit-fallback'}:${FIREBASE_PROJECT_ID}:biometric-v1`;

const SESSION_SECRET_INPUT =
  process.env.SESSION_SECRET ||
  `${process.env.SQL_PASSWORD || 'sbit-fallback'}:${FIREBASE_PROJECT_ID}:session-v1`;

const BIOMETRIC_KEY = crypto.createHash('sha256').update(BIOMETRIC_SECRET_INPUT).digest();
const SESSION_KEY = crypto.createHash('sha256').update(SESSION_SECRET_INPUT).digest();

export const CURRENT_BIOMETRIC_ALGORITHM = 'face-api-ssd-128d-v2';

export function deriveFaceIdCode(studentId: string, authTag: string): string {
  const digest = crypto
    .createHmac('sha256', BIOMETRIC_KEY)
    .update(`${studentId}:${authTag}`)
    .digest('hex')
    .slice(0, 8)
    .toUpperCase();
  return `FID-${digest}`;
}

function roundVector(vec: number[]): number[] {
  return vec.map((v) => Math.round(v * 1_000_000) / 1_000_000);
}

export function encryptBiometricDescriptor(descriptor: number[]): {
  encryptedDescriptor: string;
  iv: string;
  authTag: string;
} {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', BIOMETRIC_KEY, iv);
  const payload = JSON.stringify(descriptor);
  const encrypted = Buffer.concat([cipher.update(payload, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    encryptedDescriptor: encrypted.toString('base64'),
    iv: iv.toString('base64'),
    authTag: authTag.toString('base64'),
  };
}

export function averageLandmarkGeometry(geometries: number[][]): number[] {
  if (geometries.length === 0) {
    throw new Error('At least one landmark geometry vector is required');
  }
  const dim = geometries[0].length;
  const avg = new Array<number>(dim).fill(0);
  for (const vec of geometries) {
    if (vec.length !== dim) {
      throw new Error('Landmark geometry length mismatch');
    }
    for (let i = 0; i < dim; i++) {
      avg[i] += vec[i] / geometries.length;
    }
  }
  return avg.map((v) => Math.round(v * 100000) / 100000);
}

export function encryptBiometricTemplateV2(
  descriptors: number[][],
  landmarkGeometries?: number[][]
): {
  encryptedDescriptor: string;
  iv: string;
  authTag: string;
} {
  const normalizedSamples = descriptors.map((d) =>
    roundVector(averageAndNormalizeDescriptors([d]))
  );
  const centroid = roundVector(averageAndNormalizeDescriptors(normalizedSamples));
  const validGeoms = (landmarkGeometries || []).filter(
    (g) => Array.isArray(g) && g.length === 12 && g.every((n) => Number.isFinite(n))
  );
  const geometryCentroid =
    validGeoms.length > 0 ? averageLandmarkGeometry(validGeoms) : undefined;

  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', BIOMETRIC_KEY, iv);
  const payload = JSON.stringify({
    v: 2,
    centroid,
    samples: normalizedSamples,
    ...(geometryCentroid ? { geometryCentroid } : {}),
  });
  const encrypted = Buffer.concat([cipher.update(payload, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    encryptedDescriptor: encrypted.toString('base64'),
    iv: iv.toString('base64'),
    authTag: authTag.toString('base64'),
  };
}

export function decryptBiometricDescriptor(
  encryptedDescriptor: string,
  iv: string,
  authTag: string
): number[] {
  const tmpl = decryptBiometricTemplate(encryptedDescriptor, iv, authTag);
  return tmpl.centroid;
}

export function decryptBiometricTemplate(
  encryptedDescriptor: string,
  iv: string,
  authTag: string
): { centroid: number[]; samples: number[][]; geometryCentroid?: number[] } {
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    BIOMETRIC_KEY,
    Buffer.from(iv, 'base64')
  );
  decipher.setAuthTag(Buffer.from(authTag, 'base64'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(encryptedDescriptor, 'base64')),
    decipher.final(),
  ]);
  const parsed = JSON.parse(decrypted.toString('utf8'));
  if (Array.isArray(parsed) && parsed.length === 128) {
    const centroid = averageAndNormalizeDescriptors([parsed as number[]]);
    return { centroid, samples: [centroid] };
  }
  if (
    parsed &&
    typeof parsed === 'object' &&
    parsed.v === 2 &&
    Array.isArray(parsed.centroid) &&
    parsed.centroid.length === 128 &&
    Array.isArray(parsed.samples) &&
    parsed.samples.length >= 1
  ) {
    const validSamples = (parsed.samples as unknown[]).filter(
      (s): s is number[] => Array.isArray(s) && s.length === 128
    );
    if (validSamples.length === 0) {
      throw new Error('Corrupted biometric template samples');
    }
    const geometryCentroid =
      Array.isArray(parsed.geometryCentroid) &&
      parsed.geometryCentroid.length === 12 &&
      (parsed.geometryCentroid as unknown[]).every((n) => typeof n === 'number' && Number.isFinite(n))
        ? (parsed.geometryCentroid as number[])
        : undefined;
    return {
      centroid: averageAndNormalizeDescriptors([parsed.centroid as number[]]),
      samples: validSamples.map((s) => averageAndNormalizeDescriptors([s])),
      geometryCentroid,
    };
  }
  throw new Error('Corrupted biometric template');
}

export function computeFaceDistance(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) {
    throw new Error('Descriptor dimension mismatch');
  }
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    const diff = a[i] - b[i];
    sum += diff * diff;
  }
  return Math.sqrt(sum);
}

export function computeCosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) {
    throw new Error('Descriptor dimension mismatch');
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (denom === 0) return 0;
  return Math.max(-1, Math.min(1, dot / denom));
}

export function computeLandmarkGeometryMatch(
  enrolledGeometry: number[],
  liveGeometries: number[][]
): {
  matched: boolean;
  distance: number;
  cosineSimilarity: number;
  inconsistentGeometry: boolean;
} {
  if (
    !Array.isArray(enrolledGeometry) ||
    enrolledGeometry.length !== 12 ||
    liveGeometries.length === 0
  ) {
    return {
      matched: false,
      distance: 1,
      cosineSimilarity: 0,
      inconsistentGeometry: true,
    };
  }
  const validLive = liveGeometries.filter(
    (g) => Array.isArray(g) && g.length === 12 && g.every((n) => Number.isFinite(n))
  );
  if (validLive.length === 0) {
    return {
      matched: false,
      distance: 1,
      cosineSimilarity: 0,
      inconsistentGeometry: true,
    };
  }

  // Ensure live frames depict consistent facial bone proportions across captures
  for (let i = 0; i < validLive.length; i++) {
    for (let j = i + 1; j < validLive.length; j++) {
      let sq = 0;
      for (let k = 0; k < 12; k++) {
        const d = validLive[i][k] - validLive[j][k];
        sq += d * d;
      }
      const rms = Math.sqrt(sq / 12);
      if (rms > 0.14) {
        return {
          matched: false,
          distance: rms,
          cosineSimilarity: 0,
          inconsistentGeometry: true,
        };
      }
    }
  }

  const avgLive = averageLandmarkGeometry(validLive);
  let sqDiff = 0;
  for (let k = 0; k < 12; k++) {
    const d = avgLive[k] - enrolledGeometry[k];
    sqDiff += d * d;
  }
  const rmsDistance = Math.round(Math.sqrt(sqDiff / 12) * 10000) / 10000;
  const cosineSimilarity =
    Math.round(computeCosineSimilarity(avgLive, enrolledGeometry) * 10000) / 10000;

  return {
    matched: rmsDistance <= 0.14 && cosineSimilarity >= 0.985,
    distance: rmsDistance,
    cosineSimilarity,
    inconsistentGeometry: false,
  };
}

export function averageAndNormalizeDescriptors(descriptors: number[][]): number[] {
  if (descriptors.length === 0) {
    throw new Error('At least one descriptor is required');
  }
  const dim = descriptors[0].length;
  const avg = new Array<number>(dim).fill(0);
  for (const vec of descriptors) {
    if (vec.length !== dim) {
      throw new Error('Descriptor length mismatch');
    }
    for (let i = 0; i < dim; i++) {
      avg[i] += vec[i] / descriptors.length;
    }
  }
  const norm = Math.sqrt(avg.reduce((acc, v) => acc + v * v, 0));
  if (norm === 0) return avg;
  return avg.map((v) => v / norm);
}

export function areEnrollmentSamplesConsistent(
  descriptors: number[][],
  maxPairwiseDistance = 0.22
): boolean {
  if (descriptors.length < 2) return false;
  const normalized = descriptors.map((d) => averageAndNormalizeDescriptors([d]));
  for (const vec of normalized) {
    const normSq = vec.reduce((acc, v) => acc + v * v, 0);
    if (normSq < 0.5) return false;
  }
  for (let i = 0; i < normalized.length; i++) {
    for (let j = i + 1; j < normalized.length; j++) {
      if (computeFaceDistance(normalized[i], normalized[j]) > maxPairwiseDistance) {
        return false;
      }
    }
  }
  return true;
}

export function verifyLiveFaceDescriptors(params: {
  enrolledVector: number[];
  enrolledSamples?: number[][];
  liveDescriptors: number[][];
  threshold: number;
}): {
  matched: boolean;
  distance: number;
  maxFrameDistance: number;
  confidence: number;
  cosineSimilarity: number;
  samplesMatchedCount: number;
  totalSamplesCount: number;
  inconsistentFrames: boolean;
} {
  const { enrolledVector, enrolledSamples, liveDescriptors, threshold } = params;
  const normalizedEnrolled = averageAndNormalizeDescriptors([enrolledVector]);
  const normalizedFrames = liveDescriptors.map((d) => averageAndNormalizeDescriptors([d]));
  const totalSamplesCount = enrolledSamples?.length ?? 1;
  for (const vec of normalizedFrames) {
    const normSq = vec.reduce((acc, v) => acc + v * v, 0);
    if (normSq < 0.5) {
      return {
        matched: false,
        distance: 2,
        maxFrameDistance: 2,
        confidence: 0,
        cosineSimilarity: 0,
        samplesMatchedCount: 0,
        totalSamplesCount,
        inconsistentFrames: true,
      };
    }
  }

  for (let i = 0; i < normalizedFrames.length; i++) {
    for (let j = i + 1; j < normalizedFrames.length; j++) {
      if (computeFaceDistance(normalizedFrames[i], normalizedFrames[j]) > 0.22) {
        return {
          matched: false,
          distance: 1,
          maxFrameDistance: 1,
          confidence: 0,
          cosineSimilarity: 0,
          samplesMatchedCount: 0,
          totalSamplesCount,
          inconsistentFrames: true,
        };
      }
    }
  }

  const avgLive = averageAndNormalizeDescriptors(normalizedFrames);
  const avgDistance = computeFaceDistance(avgLive, normalizedEnrolled);
  const cosineSim = computeCosineSimilarity(avgLive, normalizedEnrolled);
  const minCosineThreshold = 1 - (threshold * threshold) / 2 - 0.001;
  const frameDistances = normalizedFrames.map((f) => computeFaceDistance(f, normalizedEnrolled));
  const maxFrameDistance = Math.max(...frameDistances);

  let perSampleMatched = true;
  let samplesMatchedCount = avgDistance <= threshold ? 1 : 0;
  if (enrolledSamples && enrolledSamples.length >= 2) {
    const normalizedEnrolledSamples = enrolledSamples.map((s) =>
      averageAndNormalizeDescriptors([s])
    );
    const avgSampleDistances = normalizedEnrolledSamples.map((s) =>
      computeFaceDistance(avgLive, s)
    );
    const meanSampleDistance =
      avgSampleDistances.reduce((a, b) => a + b, 0) / avgSampleDistances.length;
    const minNeededMatches = Math.ceil(normalizedEnrolledSamples.length * 0.66);
    samplesMatchedCount = avgSampleDistances.filter((d) => d <= threshold + 0.01).length;

    const everyFrameConsistentWithSamples = normalizedFrames.every((frame) => {
      const withinLimit = normalizedEnrolledSamples.filter(
        (s) => computeFaceDistance(frame, s) <= threshold + 0.01
      ).length;
      return withinLimit >= minNeededMatches;
    });

    perSampleMatched =
      meanSampleDistance <= threshold + 0.005 && everyFrameConsistentWithSamples;
  }

  const matched =
    avgDistance <= threshold &&
    maxFrameDistance <= threshold &&
    cosineSim >= minCosineThreshold &&
    perSampleMatched;
  const confidence = Math.max(0, Math.min(1, Math.round((1 - avgDistance) * 1000) / 1000));
  return {
    matched,
    distance: avgDistance,
    maxFrameDistance,
    confidence,
    cosineSimilarity: Math.round(cosineSim * 1000) / 1000,
    samplesMatchedCount,
    totalSamplesCount,
    inconsistentFrames: false,
  };
}

export function deriveClassroomPin(stepIndex: number): string {
  const hmac = crypto
    .createHmac('sha256', SESSION_KEY)
    .update(`sbit:classroom-pin:${stepIndex}`)
    .digest();
  const num = ((hmac[0] & 0x7f) << 24) | (hmac[1] << 16) | (hmac[2] << 8) | hmac[3];
  return String(num % 1_000_000).padStart(6, '0');
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, originalHex] = parts;
  const derived = crypto.scryptSync(password, salt, 64);
  const original = Buffer.from(originalHex, 'hex');
  if (derived.length !== original.length) return false;
  return crypto.timingSafeEqual(derived, original);
}

export interface SessionTokenPayload {
  profileId: string;
  email: string;
  role: string;
  exp: number;
}

export function signSessionToken(payload: Omit<SessionTokenPayload, 'exp'>, ttlHours = 12): string {
  const fullPayload: SessionTokenPayload = {
    ...payload,
    exp: Date.now() + ttlHours * 3600 * 1000,
  };
  const encoded = Buffer.from(JSON.stringify(fullPayload)).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_KEY).update(encoded).digest('base64url');
  return `sbit.${encoded}.${sig}`;
}

export function verifySessionToken(token: string): SessionTokenPayload | null {
  if (!token.startsWith('sbit.') && !token.startsWith('sbist.')) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [, encoded, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', SESSION_KEY).update(encoded).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as SessionTokenPayload;
    if (!parsed.exp || Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function signAccountSetupToken(profileId: string, email: string, ttlHours = 48): string {
  const payload = {
    purpose: 'account_setup',
    profileId,
    email: email.toLowerCase(),
    exp: Date.now() + ttlHours * 3600 * 1000,
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_KEY).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifyAccountSetupToken(token: string): { profileId: string; email: string } | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', SESSION_KEY).update(encoded).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (parsed.purpose !== 'account_setup' || !parsed.exp || Date.now() > parsed.exp) {
      return null;
    }
    return { profileId: parsed.profileId, email: parsed.email };
  } catch {
    return null;
  }
}

export function computeGeofenceDistanceMeters(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): number {
  const R = 6371000;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(R * c * 10) / 10;
}

export function getISTDateString(date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

export function getISTTimeString(date = new Date()): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}

export function formatISTTimestamp(date = new Date()): string {
  return (
    new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: true,
    }).format(date) + ' IST'
  );
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_REGEX.test(value.trim());
}

export function deterministicUuid(namespaceKey: string): string {
  const hash = crypto.createHash('sha256').update(namespaceKey).digest();
  hash[6] = (hash[6] & 0x0f) | 0x40;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

