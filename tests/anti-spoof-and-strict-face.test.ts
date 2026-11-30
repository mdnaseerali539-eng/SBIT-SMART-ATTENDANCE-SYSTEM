import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import * as dotenv from 'dotenv';
import { eq } from 'drizzle-orm';

dotenv.config();

import { db, pool } from '../src/db/index.ts';
import {
  academicYears,
  attendanceSessions,
  classes,
  departments,
  profiles,
  roles,
  semesters,
  studentEnrollments,
  subjects,
} from '../src/db/schema.ts';
import { ensureBaselineSeeded, INITIAL_SUPER_ADMIN_EMAIL } from '../src/server/seed.ts';
import {
  areEnrollmentSamplesConsistent,
  averageAndNormalizeDescriptors,
  computeLandmarkGeometryMatch,
  decryptBiometricTemplate,
  encryptBiometricTemplateV2,
  getISTDateString,
  hashPassword,
  signSessionToken,
  verifyLiveFaceDescriptors,
} from '../src/server/crypto.ts';
import {
  classifyVpnOrDatacenterNetwork,
  clearLocationHistoryForTests,
  detectMockGpsTelemetry,
  getCurrentClassroomPinInfo,
  verifyCampusLocationSecurity,
  verifyClassroomPin,
  verifyWebsiteAccessSecurity,
} from '../src/server/locationAntiSpoof.ts';
import { authAndPublicRouter } from '../src/server/routes/authAndPublic.ts';
import { adminRouter } from '../src/server/routes/adminRoutes.ts';
import { studentRouter } from '../src/server/routes/studentRoutes.ts';
import { computeFaceCalibrationStatus, evaluateBlinkInHistory } from '../src/lib/faceAnalysisCore.ts';

function buildStrictVectors() {
  const base = averageAndNormalizeDescriptors([
    Array.from({ length: 128 }, (_, i) => Math.sin(i * 1.17 + 0.3)),
  ]);
  const sample2 = averageAndNormalizeDescriptors([
    base.map((v, i) => v + (i % 2 === 0 ? 0.007 : -0.007)),
  ]);
  const sample3 = averageAndNormalizeDescriptors([
    base.map((v, i) => v + (i % 3 === 0 ? 0.008 : -0.008)),
  ]);

  const rawOrtho = Array.from({ length: 128 }, (_, i) => Math.cos(i * 1.91 + 1.4));
  const dot = rawOrtho.reduce((s, v, idx) => s + v * base[idx], 0);
  const ortho = averageAndNormalizeDescriptors([
    rawOrtho.map((v, idx) => v - dot * base[idx]),
  ]);

  // Identical-lookalike sibling (~0.29 L2 distance — rejected at 0.26 Aadhaar-Strict preset)
  const closeSibling = averageAndNormalizeDescriptors([
    base.map((v, i) => v * 0.957 + ortho[i] * 0.29),
  ]);
  const parentFace = averageAndNormalizeDescriptors([
    base.map((v, i) => v * 0.91 + ortho[i] * 0.414),
  ]);

  return { base, sample2, sample3, closeSibling, parentFace, strangerFace: ortho };
}

let server: http.Server | null = null;

after(async () => {
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
  }
  await pool.end();
});

test('1. Location Anti-Spoof Unit Checks: Mock GPS telemetry, 100 km teleport jump, Wi-Fi IP allowlist & Rotating Classroom PIN', async () => {
  clearLocationHistoryForTests();

  // Android Mock Location app zero-bundle telemetry must be flagged
  const mockZeroSig = detectMockGpsTelemetry([
    {
      latitude: 17.2473,
      longitude: 80.1514,
      accuracy: 5,
      altitude: 0,
      altitudeAccuracy: null,
      speed: 0,
      heading: 0,
      timestamp: Date.now(),
    },
  ]);
  assert.equal(mockZeroSig.spoofed, true);

  // Zero/invalid accuracy must be flagged
  const zeroAcc = detectMockGpsTelemetry([
    {
      latitude: 17.2473,
      longitude: 80.1514,
      accuracy: 0,
      timestamp: Date.now(),
    },
  ]);
  assert.equal(zeroAcc.spoofed, true);

  // Desktop Wi-Fi real browser reading (null altitude/speed/heading) must pass
  const realDesktop = detectMockGpsTelemetry([
    {
      latitude: 17.2473,
      longitude: 80.1514,
      accuracy: 38,
      altitude: null,
      altitudeAccuracy: null,
      speed: null,
      heading: null,
      timestamp: Date.now(),
    },
  ]);
  assert.equal(realDesktop.spoofed, false);

  // Impossible travel check: real location 100 km away, then fake campus coordinates 5s later
  const t0 = Date.now();
  const farRes = await verifyCampusLocationSecurity({
    studentId: 'stu-teleport-test',
    clientIp: '127.0.0.1',
    locationVerificationEnabled: true,
    latitude: 18.1473, // ~100 km north of SBIT
    longitude: 80.1514,
    geolocationSamples: [{ latitude: 18.1473, longitude: 80.1514, accuracy: 25, timestamp: t0 }],
    campusLatitude: 17.2473,
    campusLongitude: 80.1514,
    geofenceRadiusMeters: 300,
    nowMs: t0,
  });
  assert.equal(farRes.allowed, false);
  assert.equal(farRes.code, 'OUTSIDE_GEOFENCE');

  const spoofTeleport = await verifyCampusLocationSecurity({
    studentId: 'stu-teleport-test',
    clientIp: '127.0.0.1',
    locationVerificationEnabled: true,
    latitude: 17.2473,
    longitude: 80.1514,
    geolocationSamples: [{ latitude: 17.2473, longitude: 80.1514, accuracy: 18, timestamp: t0 + 5000 }],
    campusLatitude: 17.2473,
    campusLongitude: 80.1514,
    geofenceRadiusMeters: 300,
    nowMs: t0 + 5000,
  });
  assert.equal(spoofTeleport.allowed, false);
  assert.equal(spoofTeleport.code, 'LOCATION_SPOOF_DETECTED');

  // Campus Wi-Fi IP Allowlist blocks remote public IP even with campus GPS
  const wifiBlocked = await verifyCampusLocationSecurity({
    studentId: 'stu-wifi-test',
    clientIp: '203.0.113.99',
    locationVerificationEnabled: true,
    latitude: 17.2473,
    longitude: 80.1514,
    campusLatitude: 17.2473,
    campusLongitude: 80.1514,
    geofenceRadiusMeters: 300,
    strictCampusNetworkMode: 'campus_wifi_ip',
    allowedCampusPublicIps: ['198.51.100.10', '198.51.11.*'],
  });
  assert.equal(wifiBlocked.allowed, false);
  assert.equal(wifiBlocked.code, 'CAMPUS_NETWORK_REQUIRED');

  const wifiAllowed = await verifyCampusLocationSecurity({
    studentId: 'stu-wifi-test',
    clientIp: '198.51.11.42',
    locationVerificationEnabled: true,
    latitude: 17.2473,
    longitude: 80.1514,
    campusLatitude: 17.2473,
    campusLongitude: 80.1514,
    geofenceRadiusMeters: 300,
    strictCampusNetworkMode: 'campus_wifi_ip',
    allowedCampusPublicIps: ['198.51.100.10', '198.51.11.*'],
  });
  assert.equal(wifiAllowed.allowed, true);

  // VPN / Proxy / Datacenter IP detection must catch VPNs & cloud proxies without false-flagging normal ISPs
  assert.equal(classifyVpnOrDatacenterNetwork('NordVPN', 'NordVPN Ltd').isVpnOrDatacenter, true);
  assert.equal(classifyVpnOrDatacenterNetwork('Cloudflare, Inc.', 'Cloudflare WARP').isVpnOrDatacenter, true);
  assert.equal(classifyVpnOrDatacenterNetwork('Amazon.com, Inc.', 'AWS EC2').isVpnOrDatacenter, true);
  assert.equal(classifyVpnOrDatacenterNetwork('M247 Europe SRL', 'M247 Ltd').isVpnOrDatacenter, true);
  assert.equal(classifyVpnOrDatacenterNetwork('Reliance Jio Infocomm Limited', 'Jio').isVpnOrDatacenter, false);
  assert.equal(classifyVpnOrDatacenterNetwork('Bharti Airtel Ltd', 'Airtel Broadband').isVpnOrDatacenter, false);
  assert.equal(classifyVpnOrDatacenterNetwork('ACT Fibernet', 'Beam Telecom Pvt Ltd').isVpnOrDatacenter, false);

  // Rotating 30s Classroom Presence PIN validation
  const pinInfo = getCurrentClassroomPinInfo();
  assert.equal(pinInfo.validWindowSeconds, 30);
  assert.match(pinInfo.pin, /^\d{6}$/);
  assert.equal(verifyClassroomPin(pinInfo.pin), true);
  assert.equal(verifyClassroomPin('000000') && pinInfo.pin !== '000000', false);
});

test('2. Strict Biometric Matching & End-to-End Anti-Mock-GPS + Classroom PIN Attendance Enforcement', async () => {
  clearLocationHistoryForTests();
  await ensureBaselineSeeded();

  const { base, sample2, sample3, closeSibling, parentFace, strangerFace } = buildStrictVectors();
  const enrolledCentroid = averageAndNormalizeDescriptors([base, sample2, sample3]);

  // Enrollment consistency blocks mixed/relative embeddings at tightened 0.22 threshold
  assert.equal(areEnrollmentSamplesConsistent([base, sample2, sample3]), true);
  assert.equal(areEnrollmentSamplesConsistent([base, closeSibling, sample2]), false);

  // Aadhaar-Strict preset (0.26) blocks close lookalike sibling, parent, and stranger
  const siblingRes = verifyLiveFaceDescriptors({
    enrolledVector: enrolledCentroid,
    enrolledSamples: [base, sample2, sample3],
    liveDescriptors: [closeSibling, closeSibling, closeSibling],
    threshold: 0.26,
  });
  assert.equal(siblingRes.matched, false);

  const parentRes = verifyLiveFaceDescriptors({
    enrolledVector: enrolledCentroid,
    enrolledSamples: [base, sample2, sample3],
    liveDescriptors: [parentFace, parentFace, parentFace],
    threshold: 0.3,
  });
  assert.equal(parentRes.matched, false);

  const strangerRes = verifyLiveFaceDescriptors({
    enrolledVector: enrolledCentroid,
    enrolledSamples: [base, sample2, sample3],
    liveDescriptors: [strangerFace, strangerFace, strangerFace],
    threshold: 0.3,
  });
  assert.equal(strangerRes.matched, false);

  const selfRes = verifyLiveFaceDescriptors({
    enrolledVector: enrolledCentroid,
    enrolledSamples: [base, sample2, sample3],
    liveDescriptors: [base, sample2, sample3],
    threshold: 0.26,
  });
  assert.equal(selfRes.matched, true);

  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use('/api', authAndPublicRouter);
  app.use('/api/admin', adminRouter);
  app.use('/api/student', studentRouter);

  server = http.createServer(app);
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const [adminProfile] = await db
    .select({ id: profiles.id, email: profiles.email })
    .from(profiles)
    .where(eq(profiles.email, INITIAL_SUPER_ADMIN_EMAIL))
    .limit(1);
  assert.ok(adminProfile);
  const adminToken = signSessionToken({
    profileId: adminProfile.id,
    email: adminProfile.email,
    role: 'super_admin',
  });

  // Before enabling Classroom PIN, /api/admin/classroom-pin must stay inactive (pin: null)
  const disabledPinRes = await fetch(`${baseUrl}/api/admin/classroom-pin`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(disabledPinRes.status, 200);
  const disabledPinJson = (await disabledPinRes.json()) as {
    pin: string | null;
    requireClassroomPin: boolean;
  };
  assert.equal(disabledPinJson.requireClassroomPin, false);
  assert.equal(disabledPinJson.pin, null);

  // Enable Aadhaar-Strict 0.26 + Require Classroom PIN via Admin API
  const patchRes = await fetch(`${baseUrl}/api/admin/settings`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      faceMatchThreshold: 0.26,
      requireClassroomPin: true,
      locationVerificationEnabled: true,
      collegeLatitude: 17.2473,
      collegeLongitude: 80.1514,
      geofenceRadiusMeters: 300,
    }),
  });
  assert.equal(patchRes.status, 200);

  const [studentRole] = await db.select().from(roles).where(eq(roles.name, 'student')).limit(1);
  const [dept] = await db.select().from(departments).limit(1);
  const [yr] = await db.select().from(academicYears).where(eq(academicYears.yearNumber, 1)).limit(1);
  const [sem] = await db.select().from(semesters).where(eq(semesters.semesterNumber, 1)).limit(1);
  const [cls] = await db.select().from(classes).limit(1);
  const [subj] = await db.select().from(subjects).limit(1);

  const uniq = `ANTISPOOF_${Date.now()}`;
  const [stuProfile] = await db
    .insert(profiles)
    .values({
      roleId: studentRole.id,
      fullName: 'Anti Spoof Student',
      email: `${uniq.toLowerCase()}@sbit.ac.in`,
      rollNumber: uniq,
      passwordHash: hashPassword('Test@12345'),
      status: 'approved',
      emailVerified: true,
    })
    .returning();

  await db.insert(studentEnrollments).values({
    studentId: stuProfile.id,
    rollNumber: uniq,
    departmentId: dept.id,
    academicYearId: yr.id,
    semesterId: sem.id,
    classId: cls.id,
    isActive: true,
    approvalRequired: false,
  });

  const stuToken = signSessionToken({
    profileId: stuProfile.id,
    email: stuProfile.email,
    role: 'student',
  });

  const enrollRes = await fetch(`${baseUrl}/api/student/biometrics/enroll`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${stuToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      consentGiven: true,
      descriptors: [base, sample2, sample3],
    }),
  });
  assert.equal(enrollRes.status, 200);

  const [ses] = await db
    .insert(attendanceSessions)
    .values({
      sessionCode: `SES-${uniq}`,
      departmentId: dept.id,
      classId: cls.id,
      academicYearId: yr.id,
      semesterId: sem.id,
      subjectId: subj.id,
      sessionDate: getISTDateString(),
      startTime: '00:00',
      endTime: '23:59',
      periodSlot: 'daily',
      status: 'active',
      createdBy: adminProfile.id,
    })
    .returning();

  // Attempt 1: Fake GPS coordinates inside campus WITHOUT valid Classroom PIN -> blocked (403)
  const noPinRes = await fetch(`${baseUrl}/api/student/attendance/mark`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${stuToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionId: ses.id,
      descriptor: sample2,
      descriptors: [base, sample2, sample3],
      livenessPassed: true,
      livenessSignals: { blinkDetected: true, headTurnDetected: true, frameVariance: 0.01 },
      latitude: 17.2473,
      longitude: 80.1514,
      classroomPin: '999999',
    }),
  });
  assert.equal(noPinRes.status, 403);
  const noPinJson = (await noPinRes.json()) as { code: string };
  assert.equal(noPinJson.code, 'CLASSROOM_PIN_REQUIRED');

  // Attempt 2: Valid Classroom PIN, but Mock GPS app zero-bundle telemetry -> blocked (403 LOCATION_SPOOF_DETECTED)
  const pinRes = await fetch(`${baseUrl}/api/admin/classroom-pin`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(pinRes.status, 200);
  const { pin, validWindowSeconds, hasActiveLiveSession } = (await pinRes.json()) as {
    pin: string | null;
    validWindowSeconds: number;
    hasActiveLiveSession: boolean;
  };
  assert.equal(hasActiveLiveSession, true);
  assert.equal(validWindowSeconds, 30);
  assert.ok(pin && /^\d{6}$/.test(pin));

  const mockGpsRes = await fetch(`${baseUrl}/api/student/attendance/mark`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${stuToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionId: ses.id,
      descriptor: sample2,
      descriptors: [base, sample2, sample3],
      livenessPassed: true,
      livenessSignals: { blinkDetected: true, headTurnDetected: true, frameVariance: 0.01 },
      latitude: 17.2473,
      longitude: 80.1514,
      geolocationSamples: [
        {
          latitude: 17.2473,
          longitude: 80.1514,
          accuracy: 5,
          altitude: 0,
          altitudeAccuracy: null,
          speed: 0,
          heading: 0,
          timestamp: Date.now(),
        },
      ],
      classroomPin: pin,
    }),
  });
  assert.equal(mockGpsRes.status, 403);
  const mockGpsJson = (await mockGpsRes.json()) as { code: string };
  assert.equal(mockGpsJson.code, 'LOCATION_SPOOF_DETECTED');

  // Attempt 3: Valid Classroom PIN + clean live telemetry + closeSibling face -> rejected FACE_MISMATCH
  const siblingAttemptRes = await fetch(`${baseUrl}/api/student/attendance/mark`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${stuToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionId: ses.id,
      descriptor: closeSibling,
      descriptors: [closeSibling, closeSibling, closeSibling],
      livenessPassed: true,
      livenessSignals: { blinkDetected: true, headTurnDetected: true, frameVariance: 0.01 },
      latitude: 17.2473,
      longitude: 80.1514,
      geolocationSamples: [
        {
          latitude: 17.2473,
          longitude: 80.1514,
          accuracy: 24,
          altitude: null,
          altitudeAccuracy: null,
          speed: null,
          heading: null,
          timestamp: Date.now(),
        },
      ],
      classroomPin: pin,
    }),
  });
  assert.equal(siblingAttemptRes.status, 403);
  const siblingJson = (await siblingAttemptRes.json()) as { code: string };
  assert.equal(siblingJson.code, 'FACE_MISMATCH');

  // Attempt 4: Genuine face + valid Classroom PIN + valid telemetry -> accepted (201)
  const validRes = await fetch(`${baseUrl}/api/student/attendance/mark`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${stuToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionId: ses.id,
      descriptor: sample2,
      descriptors: [base, sample2, sample3],
      livenessPassed: true,
      livenessSignals: { blinkDetected: true, headTurnDetected: true, frameVariance: 0.01 },
      latitude: 17.2473,
      longitude: 80.1514,
      geolocationSamples: [
        {
          latitude: 17.2473,
          longitude: 80.1514,
          accuracy: 22,
          altitude: null,
          altitudeAccuracy: null,
          speed: null,
          heading: null,
          timestamp: Date.now(),
        },
      ],
      classroomPin: pin,
    }),
  });
  assert.equal(validRes.status, 201);

  // Restore baseline settings (threshold 0.3, requireClassroomPin false) cleanly
  await fetch(`${baseUrl}/api/admin/settings`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      faceMatchThreshold: 0.3,
      requireClassroomPin: false,
      strictCampusNetworkMode: 'monitor',
    }),
  });
});

test('3. Dual-Factor Biometric Cross-Referencing: Encrypted 12D Landmark Geometry + 1:N Separation Margin', async () => {
  clearLocationHistoryForTests();
  await ensureBaselineSeeded();

  const { base, sample2, sample3 } = buildStrictVectors();
  const genuineGeom = [0.42, 0.42, 0.72, 0.56, 0.84, 0.25, 0.68, 1.15, 2.05, 1.48, 0.62, 0.28];
  const sameFaceGeom2 = genuineGeom.map((v, i) => v + (i % 2 === 0 ? 0.005 : -0.005));
  const sameFaceGeom3 = genuineGeom.map((v, i) => v + (i % 3 === 0 ? 0.004 : -0.004));
  const lookalikeDivergentGeom = [0.32, 0.33, 0.96, 0.79, 0.62, 0.38, 0.91, 1.42, 1.71, 1.19, 0.85, 0.41];

  // Unit check: AES-256-GCM encrypted V2 payload retains geometryCentroid cleanly under 16KB Firestore limit
  const encrypted = encryptBiometricTemplateV2(
    [base, sample2, sample3],
    [genuineGeom, sameFaceGeom2, sameFaceGeom3]
  );
  assert.ok(encrypted.encryptedDescriptor.length <= 16000);
  const decrypted = decryptBiometricTemplate(
    encrypted.encryptedDescriptor,
    encrypted.iv,
    encrypted.authTag
  );
  assert.ok(decrypted.geometryCentroid && decrypted.geometryCentroid.length === 12);

  const geomPass = computeLandmarkGeometryMatch(decrypted.geometryCentroid!, [
    genuineGeom,
    sameFaceGeom2,
    sameFaceGeom3,
  ]);
  assert.equal(geomPass.matched, true);

  const geomFail = computeLandmarkGeometryMatch(decrypted.geometryCentroid!, [
    lookalikeDivergentGeom,
    lookalikeDivergentGeom,
    lookalikeDivergentGeom,
  ]);
  assert.equal(geomFail.matched, false);

  // API E2E check on existing running test server instance
  const addr = server!.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const [adminProfile] = await db
    .select({ id: profiles.id, email: profiles.email })
    .from(profiles)
    .where(eq(profiles.email, INITIAL_SUPER_ADMIN_EMAIL))
    .limit(1);
  const [studentRole] = await db.select().from(roles).where(eq(roles.name, 'student')).limit(1);
  const [dept] = await db.select().from(departments).limit(1);
  const [yr] = await db.select().from(academicYears).where(eq(academicYears.yearNumber, 1)).limit(1);
  const [sem] = await db.select().from(semesters).where(eq(semesters.semesterNumber, 1)).limit(1);
  const [cls] = await db.select().from(classes).limit(1);
  const [subj] = await db.select().from(subjects).limit(1);

  const uniq = `DUALBIO_${Date.now()}`;
  const [stuProfile] = await db
    .insert(profiles)
    .values({
      roleId: studentRole.id,
      fullName: 'Dual Factor Student',
      email: `${uniq.toLowerCase()}@sbit.ac.in`,
      rollNumber: uniq,
      passwordHash: hashPassword('Test@12345'),
      status: 'approved',
      emailVerified: true,
    })
    .returning();

  await db.insert(studentEnrollments).values({
    studentId: stuProfile.id,
    rollNumber: uniq,
    departmentId: dept.id,
    academicYearId: yr.id,
    semesterId: sem.id,
    classId: cls.id,
    isActive: true,
    approvalRequired: false,
  });

  const stuToken = signSessionToken({
    profileId: stuProfile.id,
    email: stuProfile.email,
    role: 'student',
  });

  // Distinct neural vector so it doesn't collide with ANTISPOOF student's face in 1:N check
  const distinctBase = averageAndNormalizeDescriptors([
    Array.from({ length: 128 }, (_, i) => Math.cos(i * 2.31 + 0.7)),
  ]);
  const distinct2 = averageAndNormalizeDescriptors([
    distinctBase.map((v, i) => v + (i % 2 === 0 ? 0.006 : -0.006)),
  ]);
  const distinct3 = averageAndNormalizeDescriptors([
    distinctBase.map((v, i) => v + (i % 3 === 0 ? 0.007 : -0.007)),
  ]);

  const enrollRes = await fetch(`${baseUrl}/api/student/biometrics/enroll`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${stuToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      consentGiven: true,
      descriptors: [distinctBase, distinct2, distinct3],
      landmarkGeometries: [genuineGeom, sameFaceGeom2, sameFaceGeom3],
    }),
  });
  assert.equal(enrollRes.status, 200);

  // Self-check with matching neural vector BUT divergent landmark geometry must be rejected
  const testMismatchRes = await fetch(`${baseUrl}/api/student/biometrics/test-match`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${stuToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      descriptor: distinct2,
      descriptors: [distinctBase, distinct2, distinct3],
      landmarkGeometries: [lookalikeDivergentGeom, lookalikeDivergentGeom, lookalikeDivergentGeom],
      livenessPassed: true,
      livenessSignals: { blinkDetected: true, headTurnDetected: true, frameVariance: 0.01 },
    }),
  });
  assert.equal(testMismatchRes.status, 200);
  const testMismatchJson = (await testMismatchRes.json()) as {
    matched: boolean;
    geometryMismatch: boolean;
    geometryMatched: boolean;
  };
  assert.equal(testMismatchJson.matched, false);
  assert.equal(testMismatchJson.geometryMismatch, true);
  assert.equal(testMismatchJson.geometryMatched, false);

  const [ses] = await db
    .insert(attendanceSessions)
    .values({
      sessionCode: `SES-${uniq}`,
      departmentId: dept.id,
      classId: cls.id,
      academicYearId: yr.id,
      semesterId: sem.id,
      subjectId: subj.id,
      sessionDate: getISTDateString(),
      startTime: '00:00',
      endTime: '23:59',
      periodSlot: 'daily',
      status: 'active',
      createdBy: adminProfile.id,
    })
    .returning();

  // Marking attendance with divergent landmark geometry -> blocked (403 FACE_MISMATCH)
  const markFailRes = await fetch(`${baseUrl}/api/student/attendance/mark`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${stuToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionId: ses.id,
      descriptor: distinct2,
      descriptors: [distinctBase, distinct2, distinct3],
      landmarkGeometries: [lookalikeDivergentGeom, lookalikeDivergentGeom, lookalikeDivergentGeom],
      livenessPassed: true,
      livenessSignals: { blinkDetected: true, headTurnDetected: true, frameVariance: 0.01 },
      latitude: 17.2473,
      longitude: 80.1514,
      geolocationSamples: [
        { latitude: 17.2473, longitude: 80.1514, accuracy: 20, timestamp: Date.now() },
      ],
    }),
  });
  assert.equal(markFailRes.status, 403);
  const markFailJson = (await markFailRes.json()) as { code: string };
  assert.equal(markFailJson.code, 'FACE_MISMATCH');

  // Marking attendance with genuine neural + matching landmark geometry -> 201 + full verificationMetrics
  const markOkRes = await fetch(`${baseUrl}/api/student/attendance/mark`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${stuToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionId: ses.id,
      descriptor: distinct2,
      descriptors: [distinctBase, distinct2, distinct3],
      landmarkGeometries: [genuineGeom, sameFaceGeom2, sameFaceGeom3],
      livenessPassed: true,
      livenessSignals: { blinkDetected: true, headTurnDetected: true, frameVariance: 0.01 },
      latitude: 17.2473,
      longitude: 80.1514,
      geolocationSamples: [
        { latitude: 17.2473, longitude: 80.1514, accuracy: 20, timestamp: Date.now() },
      ],
    }),
  });
  assert.equal(markOkRes.status, 201);
  const markOkJson = (await markOkRes.json()) as {
    verificationMetrics: {
      geometryChecked: boolean;
      geometryMatched: boolean;
      stagesPassed: string[];
      separationMargin: number | null;
    };
  };
  assert.equal(markOkJson.verificationMetrics.geometryChecked, true);
  assert.equal(markOkJson.verificationMetrics.geometryMatched, true);
  assert.ok(markOkJson.verificationMetrics.stagesPassed.includes('NEURAL_128D_CONSENSUS'));
  assert.ok(markOkJson.verificationMetrics.stagesPassed.includes('LANDMARK_GEOMETRY_68PT'));
  assert.ok(markOkJson.verificationMetrics.stagesPassed.includes('EXCLUSIVITY_1_TO_N_MARGIN'));
});

test('4. Blink Detection Calibration: Detects Real First Blink While Rejecting Static EAR', () => {
  // Static photo / unwavering open eyes should NOT trigger a blink
  let hist: number[] = [];
  for (const ear of [0.305, 0.304, 0.306, 0.305, 0.304, 0.305]) {
    const res = evaluateBlinkInHistory(hist, ear);
    hist = res.history;
    assert.equal(res.blinkDetected, false);
  }

  // Natural fast webcam blink (open ~0.30 -> dip ~0.245 -> open ~0.30) must trigger immediately
  let naturalHist = [0.302, 0.299, 0.304];
  const blinkRes = evaluateBlinkInHistory(naturalHist, 0.245);
  assert.equal(blinkRes.blinkDetected, true);

  // Quick partial blink (open ~0.295 -> dip ~0.265) triggers step/relative dip cleanly
  const quickHist = [0.295, 0.296, 0.294];
  const quickRes = evaluateBlinkInHistory(quickHist, 0.264);
  assert.equal(quickRes.blinkDetected, true);
});

test('5. Face Calibration Helper Status: Confidence Meter & Real-Time Positioning Instructions', () => {
  const initStatus = computeFaceCalibrationStatus(null);
  assert.equal(initStatus.confidenceScore, 0);
  assert.equal(initStatus.isReady, false);

  const darkEmpty = computeFaceCalibrationStatus({
    faceCount: 0,
    brightness: 12,
    lightingOk: false,
    centeringOk: false,
    sizeOk: false,
    poseOk: false,
    guidanceMessage: '',
    ear: null,
    yawRatio: null,
    descriptor: null,
    landmarkGeometry: null,
    box: null,
    boxCenter: null,
  });
  assert.equal(darkEmpty.isReady, false);
  assert.ok(darkEmpty.confidenceScore < 15);
  assert.match(darkEmpty.instruction.toLowerCase(), /light/);

  const tooFar = computeFaceCalibrationStatus({
    faceCount: 1,
    brightness: 130,
    sharpnessScore: 8,
    lightingOk: true,
    centeringOk: true,
    sizeOk: false,
    poseOk: true,
    guidanceMessage: '',
    ear: 0.3,
    yawRatio: 0.5,
    descriptor: null,
    landmarkGeometry: null,
    box: { x: 200, y: 150, width: 40, height: 50 },
    boxNorm: { x: 0.4, y: 0.35, width: 0.06, height: 0.1 },
    boxCenter: { x: 0.43, y: 0.4 },
  });
  assert.equal(tooFar.isReady, false);
  assert.match(tooFar.instruction.toLowerCase(), /closer/);

  const optimal = computeFaceCalibrationStatus(
    {
      faceCount: 1,
      brightness: 135,
      sharpnessScore: 9,
      lightingOk: true,
      centeringOk: true,
      sizeOk: true,
      poseOk: true,
      guidanceMessage: '',
      ear: 0.31,
      yawRatio: 0.5,
      descriptor: null,
      landmarkGeometry: null,
      box: { x: 200, y: 120, width: 200, height: 220 },
      boxNorm: { x: 0.32, y: 0.25, width: 0.31, height: 0.45 },
      boxCenter: { x: 0.47, y: 0.47 },
      livenessHeatmap: {
        gridCols: 4,
        gridRows: 4,
        cells: Array(16).fill(0.8),
        textureScore: 0.8,
        moireRiskScore: 0.1,
        glareRatio: 0.02,
        motionParallaxScore: 0.3,
        antiSpoofPassed: true,
        spoofStatus: 'live_skin_verified',
        spoofReason: 'OK',
      },
    },
    true
  );
  assert.equal(optimal.isReady, true);
  assert.equal(optimal.tier, 'optimal');
  assert.ok(optimal.confidenceScore >= 90);
});

test('6. Phone VPN & Location-Changing App Blocking: Blocks Both Website Entry and Attendance Marking', async () => {
  clearLocationHistoryForTests();
  await ensureBaselineSeeded();

  // 1. Mobile VPN provider signatures
  assert.equal(classifyVpnOrDatacenterNetwork('Turbo VPN', 'Innovative Connecting').isVpnOrDatacenter, true);
  assert.equal(classifyVpnOrDatacenterNetwork('SuperVPN', 'SuperSoftTech').isVpnOrDatacenter, true);
  assert.equal(classifyVpnOrDatacenterNetwork('Hola', 'Hola Networks Ltd').isVpnOrDatacenter, true);
  assert.equal(classifyVpnOrDatacenterNetwork('Tailscale', 'Tailscale Inc.').isVpnOrDatacenter, true);
  assert.equal(classifyVpnOrDatacenterNetwork('iCloud Private Relay', 'Apple Inc.').isVpnOrDatacenter, true);

  // 2. Fake GPS / Mock Location signatures
  assert.equal(
    detectMockGpsTelemetry([
      { latitude: 17, longitude: 80, accuracy: 15, timestamp: Date.now() },
    ]).spoofed,
    true
  );
  assert.equal(
    detectMockGpsTelemetry([
      {
        latitude: 17.2473,
        longitude: 80.1514,
        accuracy: 3,
        altitude: 0,
        altitudeAccuracy: null,
        speed: null,
        heading: null,
        timestamp: Date.now(),
      },
    ]).spoofed,
    true
  );
  assert.equal(
    detectMockGpsTelemetry([
      {
        latitude: 17.2473,
        longitude: 80.1514,
        accuracy: 4,
        altitude: null,
        altitudeAccuracy: null,
        speed: 0,
        heading: 0,
        timestamp: Date.now(),
      },
    ]).spoofed,
    true
  );

  // 3. Direct website access gate unit checks
  const phoneVpnBlock = await verifyWebsiteAccessSecurity({
    clientIp: '127.0.0.1',
    clientSecuritySignals: {
      networkType: 'vpn',
      geolocationTampered: false,
      webrtcPublicIps: [],
    },
    campusLatitude: 17.2473,
    campusLongitude: 80.1514,
  });
  assert.equal(phoneVpnBlock.allowed, false);
  assert.equal(phoneVpnBlock.code, 'VPN_OR_PROXY_DETECTED');

  const tamperedGeoBlock = await verifyWebsiteAccessSecurity({
    clientIp: '127.0.0.1',
    clientSecuritySignals: {
      networkType: 'wifi',
      geolocationTampered: true,
      webrtcPublicIps: [],
    },
    campusLatitude: 17.2473,
    campusLongitude: 80.1514,
  });
  assert.equal(tamperedGeoBlock.allowed, false);
  assert.equal(tamperedGeoBlock.code, 'LOCATION_SPOOF_DETECTED');

  const cleanAccess = await verifyWebsiteAccessSecurity({
    clientIp: '127.0.0.1',
    clientSecuritySignals: {
      networkType: 'cellular',
      geolocationTampered: false,
      webrtcPublicIps: [],
      timezone: 'Asia/Kolkata',
      timezoneOffsetMinutes: -330,
    },
    campusLatitude: 17.2473,
    campusLongitude: 80.1514,
  });
  assert.equal(cleanAccess.allowed, true);

  // 4. End-to-end API enforcement across website entry, login, attendance preflight & mark
  const addr = server!.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  // Website entry endpoint blocks active phone VPN
  const siteVpnRes = await fetch(`${baseUrl}/api/security/verify-access`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      clientSecuritySignals: {
        networkType: 'vpn',
        geolocationTampered: false,
        webrtcPublicIps: [],
      },
    }),
  });
  assert.equal(siteVpnRes.status, 403);
  const siteVpnJson = (await siteVpnRes.json()) as { allowed: boolean; code: string };
  assert.equal(siteVpnJson.allowed, false);
  assert.equal(siteVpnJson.code, 'VPN_OR_PROXY_DETECTED');

  // Website entry endpoint blocks tampered geolocation / location-changing script
  const siteSpoofRes = await fetch(`${baseUrl}/api/security/verify-access`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      clientSecuritySignals: {
        networkType: 'wifi',
        geolocationTampered: true,
        webrtcPublicIps: [],
      },
    }),
  });
  assert.equal(siteSpoofRes.status, 403);
  const siteSpoofJson = (await siteSpoofRes.json()) as { allowed: boolean; code: string };
  assert.equal(siteSpoofJson.allowed, false);
  assert.equal(siteSpoofJson.code, 'LOCATION_SPOOF_DETECTED');

  // Website entry endpoint blocks Fake GPS telemetry even before entering portal
  const siteMockGpsRes = await fetch(`${baseUrl}/api/security/verify-access`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      clientSecuritySignals: { networkType: 'cellular', geolocationTampered: false },
      geolocationSamples: [
        {
          latitude: 17.2473,
          longitude: 80.1514,
          accuracy: 3,
          altitude: 0,
          altitudeAccuracy: 0,
          speed: 0,
          heading: 0,
          timestamp: Date.now(),
        },
      ],
    }),
  });
  assert.equal(siteMockGpsRes.status, 403);
  const siteMockGpsJson = (await siteMockGpsRes.json()) as { code: string };
  assert.equal(siteMockGpsJson.code, 'LOCATION_SPOOF_DETECTED');

  // Clean website entry passes
  const siteOkRes = await fetch(`${baseUrl}/api/security/verify-access`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      clientSecuritySignals: {
        networkType: 'wifi',
        geolocationTampered: false,
        webrtcPublicIps: [],
        timezone: 'Asia/Kolkata',
        timezoneOffsetMinutes: -330,
      },
    }),
  });
  assert.equal(siteOkRes.status, 200);
  const siteOkJson = (await siteOkRes.json()) as { allowed: boolean };
  assert.equal(siteOkJson.allowed, true);

  // Login endpoint blocks VPN before issuing a token
  const loginVpnRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: INITIAL_SUPER_ADMIN_EMAIL,
      password: 'WrongOrAnyPassword123',
      clientSecuritySignals: { networkType: 'vpn', geolocationTampered: false },
    }),
  });
  assert.equal(loginVpnRes.status, 403);
  const loginVpnJson = (await loginVpnRes.json()) as { code: string };
  assert.equal(loginVpnJson.code, 'VPN_OR_PROXY_DETECTED');

  // Student attendance preflight & mark endpoints block VPN and tampered geolocation
  const [studentRole] = await db.select().from(roles).where(eq(roles.name, 'student')).limit(1);
  const [dept] = await db.select().from(departments).limit(1);
  const [yr] = await db.select().from(academicYears).where(eq(academicYears.yearNumber, 1)).limit(1);
  const [sem] = await db.select().from(semesters).where(eq(semesters.semesterNumber, 1)).limit(1);
  const [cls] = await db.select().from(classes).limit(1);
  const [subj] = await db.select().from(subjects).limit(1);
  const [adminProfile] = await db
    .select({ id: profiles.id })
    .from(profiles)
    .where(eq(profiles.email, INITIAL_SUPER_ADMIN_EMAIL))
    .limit(1);

  const uniq = `VPNGUARD_${Date.now()}`;
  const [stuProfile] = await db
    .insert(profiles)
    .values({
      roleId: studentRole.id,
      fullName: 'VPN Guard Student',
      email: `${uniq.toLowerCase()}@sbit.ac.in`,
      rollNumber: uniq,
      passwordHash: hashPassword('Test@12345'),
      status: 'approved',
      emailVerified: true,
    })
    .returning();

  await db.insert(studentEnrollments).values({
    studentId: stuProfile.id,
    rollNumber: uniq,
    departmentId: dept.id,
    academicYearId: yr.id,
    semesterId: sem.id,
    classId: cls.id,
    isActive: true,
    approvalRequired: false,
  });

  const stuToken = signSessionToken({
    profileId: stuProfile.id,
    email: stuProfile.email,
    role: 'student',
  });

  const { base, sample2, sample3 } = buildStrictVectors();
  const distinctBase = averageAndNormalizeDescriptors([
    base.map((v, i) => v + (i % 5 === 0 ? 0.25 : -0.1)),
  ]);
  const distinct2 = averageAndNormalizeDescriptors([
    distinctBase.map((v, i) => v + (i % 2 === 0 ? 0.005 : -0.005)),
  ]);
  const distinct3 = averageAndNormalizeDescriptors([
    distinctBase.map((v, i) => v + (i % 3 === 0 ? 0.006 : -0.006)),
  ]);

  await fetch(`${baseUrl}/api/student/biometrics/enroll`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${stuToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      consentGiven: true,
      descriptors: [distinctBase, distinct2, distinct3],
    }),
  });

  const [ses] = await db
    .insert(attendanceSessions)
    .values({
      sessionCode: `SES-${uniq}`,
      departmentId: dept.id,
      classId: cls.id,
      academicYearId: yr.id,
      semesterId: sem.id,
      subjectId: subj.id,
      sessionDate: getISTDateString(),
      startTime: '00:00',
      endTime: '23:59',
      periodSlot: 'daily',
      status: 'active',
      createdBy: adminProfile.id,
    })
    .returning();

  const preflightVpnRes = await fetch(`${baseUrl}/api/student/attendance/location-security-check`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${stuToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      latitude: 17.2473,
      longitude: 80.1514,
      clientSecuritySignals: { networkType: 'vpn', geolocationTampered: false },
    }),
  });
  assert.equal(preflightVpnRes.status, 200);
  const preflightVpnJson = (await preflightVpnRes.json()) as { allowed: boolean; code: string };
  assert.equal(preflightVpnJson.allowed, false);
  assert.equal(preflightVpnJson.code, 'VPN_OR_PROXY_DETECTED');

  const markVpnRes = await fetch(`${baseUrl}/api/student/attendance/mark`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${stuToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionId: ses.id,
      descriptor: sample2,
      descriptors: [base, sample2, sample3],
      livenessPassed: true,
      livenessSignals: { blinkDetected: true, headTurnDetected: true, frameVariance: 0.01 },
      latitude: 17.2473,
      longitude: 80.1514,
      clientSecuritySignals: { networkType: 'vpn', geolocationTampered: false },
    }),
  });
  assert.equal(markVpnRes.status, 403);
  const markVpnJson = (await markVpnRes.json()) as { code: string };
  assert.equal(markVpnJson.code, 'VPN_OR_PROXY_DETECTED');

  const markTamperRes = await fetch(`${baseUrl}/api/student/attendance/mark`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${stuToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionId: ses.id,
      descriptor: sample2,
      descriptors: [base, sample2, sample3],
      livenessPassed: true,
      livenessSignals: { blinkDetected: true, headTurnDetected: true, frameVariance: 0.01 },
      latitude: 17.2473,
      longitude: 80.1514,
      clientSecuritySignals: { networkType: 'wifi', geolocationTampered: true },
    }),
  });
  assert.equal(markTamperRes.status, 403);
  const markTamperJson = (await markTamperRes.json()) as { code: string };
  assert.equal(markTamperJson.code, 'LOCATION_SPOOF_DETECTED');
});



