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
  classes,
  departments,
  profiles,
  roles,
  semesters,
  staffAssignments,
  studentEnrollments,
  subjects,
} from '../src/db/schema.ts';
import { ensureBaselineSeeded, INITIAL_SUPER_ADMIN_EMAIL } from '../src/server/seed.ts';
import { signSessionToken } from '../src/server/crypto.ts';
import { authAndPublicRouter } from '../src/server/routes/authAndPublic.ts';
import { adminRouter } from '../src/server/routes/adminRoutes.ts';
import { staffRouter } from '../src/server/routes/staffRoutes.ts';
import { studentRouter } from '../src/server/routes/studentRoutes.ts';

let server: http.Server | null = null;

after(async () => {
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
  }
  await pool.end();
});

test('Notifications & Class Rescheduling: attendance updates, session reschedule, cancel alerts, and read state', async () => {
  await ensureBaselineSeeded();

  const app = express();
  app.use(express.json());
  app.use('/api', authAndPublicRouter);
  app.use('/api/admin', adminRouter);
  app.use('/api/staff', staffRouter);
  app.use('/api/student', studentRouter);

  server = http.createServer(app);
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  async function apiJson<T>(
    path: string,
    opts: { method?: string; token?: string; body?: unknown } = {}
  ): Promise<{ status: number; data: T }> {
    const res = await fetch(`${baseUrl}${path}`, {
      method: opts.method || 'GET',
      headers: {
        'Content-Type': 'application/json',
        ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const data = (await res.json()) as T;
    return { status: res.status, data };
  }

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

  const [dept] = await db.select().from(departments).limit(1);
  const [year] = await db.select().from(academicYears).limit(1);
  const [sem] = await db.select().from(semesters).limit(1);
  const [cls] = await db.select().from(classes).where(eq(classes.departmentId, dept.id)).limit(1);
  const [subj] = await db.select().from(subjects).where(eq(subjects.departmentId, dept.id)).limit(1);
  const [studentRole] = await db.select().from(roles).where(eq(roles.name, 'student')).limit(1);
  const [staffRole] = await db.select().from(roles).where(eq(roles.name, 'staff')).limit(1);
  assert.ok(dept && year && sem && cls && subj && studentRole && staffRole);

  const tag = `NOTIF${Date.now()}`;
  const [studentProfile] = await db
    .insert(profiles)
    .values({
      fullName: 'Notification Test Student',
      email: `${tag.toLowerCase()}-stu@example.edu`,
      rollNumber: `${tag}S1`,
      roleId: studentRole.id,
      status: 'approved',
    })
    .returning();

  await db.insert(studentEnrollments).values({
    studentId: studentProfile.id,
    rollNumber: `${tag}S1`,
    departmentId: dept.id,
    academicYearId: cls.academicYearId,
    semesterId: cls.semesterId,
    classId: cls.id,
    isActive: true,
  });

  const [staffProfile] = await db
    .insert(profiles)
    .values({
      fullName: 'Notification Test Staff',
      email: `${tag.toLowerCase()}-staff@example.edu`,
      employeeId: `${tag}EMP1`,
      roleId: staffRole.id,
      status: 'approved',
    })
    .returning();

  await db.insert(staffAssignments).values({
    staffId: staffProfile.id,
    departmentId: dept.id,
    classId: cls.id,
    subjectId: subj.id,
    canCreateSessions: true,
  });

  const studentToken = signSessionToken({
    profileId: studentProfile.id,
    email: studentProfile.email,
    role: 'student',
  });
  const staffToken = signSessionToken({
    profileId: staffProfile.id,
    email: staffProfile.email,
    role: 'staff',
  });

  // 1. Create a session on a non-holiday weekday
  const createSes = await apiJson<{ session: { id: string } }>('/api/admin/sessions', {
    method: 'POST',
    token: adminToken,
    body: {
      departmentId: dept.id,
      classId: cls.id,
      subjectId: subj.id,
      sessionDate: '2099-05-04',
      startTime: '09:30',
      endTime: '10:30',
      periodSlot: 'period_1',
      status: 'active',
    },
  });
  assert.equal(createSes.status, 201);
  const sessionId = createSes.data.session.id;

  // 2. Admin direct attendance correction creates an 'attendance_updated' notification for the student
  const correctRes = await apiJson<{ message: string }>('/api/admin/attendance/correct', {
    method: 'POST',
    token: adminToken,
    body: {
      studentId: studentProfile.id,
      sessionId,
      status: 'present',
      reason: 'Approved campus activity attendance update',
    },
  });
  assert.equal(correctRes.status, 200);

  const stuNotif1 = await apiJson<{
    items: Array<{ id: string; type: string; title: string; message: string; isRead: boolean }>;
    unreadCount: number;
  }>('/api/notifications', { token: studentToken });
  assert.equal(stuNotif1.status, 200);
  assert.equal(stuNotif1.data.unreadCount, 1);
  assert.equal(stuNotif1.data.items[0].type, 'attendance_updated');
  assert.equal(stuNotif1.data.items[0].isRead, false);

  // 3. Invalid reschedule time window is rejected
  const badReschedule = await apiJson<{ error: string }>(`/api/staff/sessions/${sessionId}/reschedule`, {
    method: 'PATCH',
    token: staffToken,
    body: {
      sessionDate: '2099-05-05',
      startTime: '14:00',
      endTime: '13:00',
    },
  });
  assert.equal(badReschedule.status, 400);

  // 4. Staff reschedules session -> notifies enrolled student, excludes acting staff
  const staffReschedule = await apiJson<{
    message: string;
    session: { sessionDate: string; startTime: string; endTime: string };
    notifiedCount: number;
  }>(`/api/staff/sessions/${sessionId}/reschedule`, {
    method: 'PATCH',
    token: staffToken,
    body: {
      sessionDate: '2099-05-05',
      startTime: '11:00',
      endTime: '12:00',
      reason: 'Room maintenance moved lecture to 11:00 AM',
    },
  });
  assert.equal(staffReschedule.status, 200);
  assert.equal(staffReschedule.data.session.sessionDate, '2099-05-05');
  assert.equal(staffReschedule.data.session.startTime, '11:00');
  assert.equal(staffReschedule.data.session.endTime, '12:00');
  assert.ok(staffReschedule.data.notifiedCount >= 1);

  const stuNotif2 = await apiJson<{
    items: Array<{ id: string; type: string; title: string; message: string; isRead: boolean }>;
    unreadCount: number;
  }>('/api/notifications', { token: studentToken });
  assert.equal(stuNotif2.status, 200);
  assert.equal(stuNotif2.data.unreadCount, 2);
  assert.ok(stuNotif2.data.items.some((n) => n.type === 'class_rescheduled'));

  // 5. Admin cancels session -> notifies both student and assigned staff
  const cancelRes = await apiJson<{ session: { status: string } }>(
    `/api/admin/sessions/${sessionId}/status`,
    {
      method: 'PATCH',
      token: adminToken,
      body: { status: 'cancelled' },
    }
  );
  assert.equal(cancelRes.status, 200);
  assert.equal(cancelRes.data.session.status, 'cancelled');

  const staffNotifs = await apiJson<{
    items: Array<{ id: string; type: string; isRead: boolean }>;
    unreadCount: number;
  }>('/api/notifications', { token: staffToken });
  assert.equal(staffNotifs.status, 200);
  assert.ok(staffNotifs.data.unreadCount >= 1);
  assert.ok(staffNotifs.data.items.some((n) => n.type === 'class_rescheduled'));

  // 6. Rescheduling a cancelled session must fail with 400
  const cancelledReschedule = await apiJson<{ error: string }>(
    `/api/admin/sessions/${sessionId}/reschedule`,
    {
      method: 'PATCH',
      token: adminToken,
      body: {
        sessionDate: '2099-05-06',
        startTime: '09:00',
        endTime: '10:00',
      },
    }
  );
  assert.equal(cancelledReschedule.status, 400);

  // 7. Mark single notification read & mark all read
  const stuNotif3 = await apiJson<{
    items: Array<{ id: string; isRead: boolean }>;
    unreadCount: number;
  }>('/api/notifications', { token: studentToken });
  assert.equal(stuNotif3.data.unreadCount, 3);

  const markOne = await apiJson<{ message: string }>(
    `/api/notifications/${stuNotif3.data.items[0].id}/read`,
    { method: 'PATCH', token: studentToken }
  );
  assert.equal(markOne.status, 200);

  const stuNotifAfterOne = await apiJson<{ unreadCount: number }>('/api/notifications', {
    token: studentToken,
  });
  assert.equal(stuNotifAfterOne.data.unreadCount, 2);

  const markAll = await apiJson<{ message: string }>('/api/notifications/read-all', {
    method: 'POST',
    token: studentToken,
  });
  assert.equal(markAll.status, 200);

  const stuNotifAfterAll = await apiJson<{ unreadCount: number }>('/api/notifications', {
    token: studentToken,
  });
  assert.equal(stuNotifAfterAll.data.unreadCount, 0);
});
