import { and, eq, ne } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { biometricTemplates } from '../db/schema.ts';
import {
  averageAndNormalizeDescriptors,
  computeFaceDistance,
  computeLandmarkGeometryMatch,
  CURRENT_BIOMETRIC_ALGORITHM,
  decryptBiometricTemplate,
  verifyLiveFaceDescriptors,
} from './crypto.ts';
import { ensureHydratedFromFirestore } from './firestoreRestSync.ts';

export interface UniqueEmbeddingCheckResult {
  unique: boolean;
  closestOtherDistance: number | null;
  collidingStudentId: string | null;
}

/**
 * Ensures a student's newly enrolled face embedding does not collide with
 * another student's active enrolled embedding in the database.
 */
export async function assertUniqueFaceEmbeddingForStudent(params: {
  studentId: string;
  candidateDescriptors: number[][];
  threshold: number;
}): Promise<UniqueEmbeddingCheckResult> {
  await ensureHydratedFromFirestore();
  const normalizedSamples = params.candidateDescriptors.map((d) =>
    averageAndNormalizeDescriptors([d])
  );
  const candidateCentroid = averageAndNormalizeDescriptors(normalizedSamples);
  const collisionLimit = Math.max(params.threshold + 0.04, 0.34);

  const otherTemplates = await db
    .select({
      studentId: biometricTemplates.studentId,
      encryptedDescriptor: biometricTemplates.encryptedDescriptor,
      iv: biometricTemplates.iv,
      authTag: biometricTemplates.authTag,
    })
    .from(biometricTemplates)
    .where(
      and(
        ne(biometricTemplates.studentId, params.studentId),
        eq(biometricTemplates.isActive, true),
        eq(biometricTemplates.algorithm, CURRENT_BIOMETRIC_ALGORITHM)
      )
    );

  let closestOtherDistance: number | null = null;
  let collidingStudentId: string | null = null;

  for (const row of otherTemplates) {
    try {
      const other = decryptBiometricTemplate(row.encryptedDescriptor, row.iv, row.authTag);
      const centroidDist = computeFaceDistance(candidateCentroid, other.centroid);
      const sampleDist =
        other.samples.length > 0
          ? Math.min(
              ...other.samples.map((s) => computeFaceDistance(candidateCentroid, s))
            )
          : centroidDist;
      const effectiveDist = Math.min(centroidDist, sampleDist);

      if (closestOtherDistance === null || effectiveDist < closestOtherDistance) {
        closestOtherDistance = effectiveDist;
      }

      if (effectiveDist <= collisionLimit) {
        collidingStudentId = row.studentId;
        break;
      }
    } catch {
      // Ignore unreadable/legacy rows so one bad record cannot block enrollment
    }
  }

  return {
    unique: collidingStudentId === null,
    closestOtherDistance,
    collidingStudentId,
  };
}

export interface AuthenticatedEmbeddingVerificationResult {
  matched: boolean;
  distance: number;
  maxFrameDistance: number;
  confidence: number;
  cosineSimilarity: number;
  samplesMatchedCount: number;
  totalSamplesCount: number;
  inconsistentFrames: boolean;
  ambiguousIdentity: boolean;
  geometryChecked: boolean;
  geometryMatched: boolean;
  geometryMismatch: boolean;
  geometryDistance: number | null;
  geometryCosineSimilarity: number | null;
  closestOtherDistance: number | null;
  separationMargin: number | null;
  stagesPassed: string[];
}

/**
 * Performs multi-stage cross-referencing of live camera captures against the stored
 * AES-256-GCM encrypted biometric template:
 *   Stage 1: 128D Neural Feature Vector Consensus (centroid, per-frame, cosine & sample quorum)
 *   Stage 2: 12D Craniofacial Landmark Geometry Cross-Reference (when template & capture include geometry)
 *   Stage 3: 1:N Exclusivity & Separation Margin Check across all other enrolled students
 */
export async function verifyAuthenticatedUserFaceEmbedding(params: {
  studentId: string;
  enrolledCentroid: number[];
  enrolledSamples: number[][];
  enrolledGeometry?: number[];
  liveDescriptors: number[][];
  liveGeometries?: number[][];
  threshold: number;
}): Promise<AuthenticatedEmbeddingVerificationResult> {
  await ensureHydratedFromFirestore();
  const baseResult = verifyLiveFaceDescriptors({
    enrolledVector: params.enrolledCentroid,
    enrolledSamples: params.enrolledSamples,
    liveDescriptors: params.liveDescriptors,
    threshold: params.threshold,
  });

  const stagesPassed: string[] = [];
  if (baseResult.matched) {
    stagesPassed.push('NEURAL_128D_CONSENSUS');
  }

  // Stage 2: Landmark Geometry Cross-Reference (enabled when both stored & live geometry vectors exist)
  let geometryChecked = false;
  let geometryMatched = true;
  let geometryMismatch = false;
  let geometryDistance: number | null = null;
  let geometryCosineSimilarity: number | null = null;

  if (
    params.enrolledGeometry &&
    params.enrolledGeometry.length === 12 &&
    params.liveGeometries &&
    params.liveGeometries.length > 0
  ) {
    geometryChecked = true;
    const geomResult = computeLandmarkGeometryMatch(
      params.enrolledGeometry,
      params.liveGeometries
    );
    geometryDistance = geomResult.distance;
    geometryCosineSimilarity = geomResult.cosineSimilarity;
    geometryMatched = geomResult.matched;
    geometryMismatch = !geomResult.matched;
    if (geomResult.matched) {
      stagesPassed.push('LANDMARK_GEOMETRY_68PT');
    }
  }

  if (!baseResult.matched || geometryMismatch) {
    return {
      matched: false,
      distance: baseResult.distance,
      maxFrameDistance: baseResult.maxFrameDistance,
      confidence: baseResult.confidence,
      cosineSimilarity: baseResult.cosineSimilarity,
      samplesMatchedCount: baseResult.samplesMatchedCount,
      totalSamplesCount: baseResult.totalSamplesCount,
      inconsistentFrames: baseResult.inconsistentFrames,
      ambiguousIdentity: false,
      geometryChecked,
      geometryMatched,
      geometryMismatch,
      geometryDistance,
      geometryCosineSimilarity,
      closestOtherDistance: null,
      separationMargin: null,
      stagesPassed,
    };
  }

  // Stage 3: 1:N Cross-Identity Exclusivity & Separation Margin Check
  const avgLive = averageAndNormalizeDescriptors(
    params.liveDescriptors.map((d) => averageAndNormalizeDescriptors([d]))
  );
  const otherTemplates = await db
    .select({
      studentId: biometricTemplates.studentId,
      encryptedDescriptor: biometricTemplates.encryptedDescriptor,
      iv: biometricTemplates.iv,
      authTag: biometricTemplates.authTag,
    })
    .from(biometricTemplates)
    .where(
      and(
        ne(biometricTemplates.studentId, params.studentId),
        eq(biometricTemplates.isActive, true),
        eq(biometricTemplates.algorithm, CURRENT_BIOMETRIC_ALGORITHM)
      )
    );

  let closestOtherDistance: number | null = null;
  let ambiguousIdentity = false;

  for (const row of otherTemplates) {
    try {
      const other = decryptBiometricTemplate(row.encryptedDescriptor, row.iv, row.authTag);
      const centroidDist = computeFaceDistance(avgLive, other.centroid);
      const sampleDist =
        other.samples.length > 0
          ? Math.min(...other.samples.map((s) => computeFaceDistance(avgLive, s)))
          : centroidDist;
      const otherDist = Math.min(centroidDist, sampleDist);
      if (closestOtherDistance === null || otherDist < closestOtherDistance) {
        closestOtherDistance = Math.round(otherDist * 1000) / 1000;
      }

      if (
        (otherDist <= params.threshold + 0.03 && otherDist + 0.015 < baseResult.distance) ||
        (otherDist <= params.threshold && otherDist - baseResult.distance < 0.02)
      ) {
        ambiguousIdentity = true;
      }
    } catch {
      // Skip unreadable rows
    }
  }

  const separationMargin =
    closestOtherDistance !== null
      ? Math.round((closestOtherDistance - baseResult.distance) * 1000) / 1000
      : null;

  if (!ambiguousIdentity) {
    stagesPassed.push('EXCLUSIVITY_1_TO_N_MARGIN');
  }

  return {
    matched: !ambiguousIdentity,
    distance: baseResult.distance,
    maxFrameDistance: baseResult.maxFrameDistance,
    confidence: baseResult.confidence,
    cosineSimilarity: baseResult.cosineSimilarity,
    samplesMatchedCount: baseResult.samplesMatchedCount,
    totalSamplesCount: baseResult.totalSamplesCount,
    inconsistentFrames: baseResult.inconsistentFrames,
    ambiguousIdentity,
    geometryChecked,
    geometryMatched,
    geometryMismatch: false,
    geometryDistance,
    geometryCosineSimilarity,
    closestOtherDistance,
    separationMargin,
    stagesPassed,
  };
}
