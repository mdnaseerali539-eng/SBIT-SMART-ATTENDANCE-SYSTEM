import { and, eq } from 'drizzle-orm';
import { db } from '../db/index.ts';
import {
  classes,
  staffAssignments,
  studentEnrollments,
  subjects,
  userNotifications,
} from '../db/schema.ts';

export type NotificationType = 'attendance_updated' | 'class_rescheduled';

export async function createUserNotification(params: {
  recipientId: string;
  type: NotificationType;
  title: string;
  message: string;
  entityType?: string;
  entityId?: string;
}): Promise<void> {
  try {
    await db.insert(userNotifications).values({
      recipientId: params.recipientId,
      type: params.type,
      title: params.title,
      message: params.message,
      entityType: params.entityType ?? null,
      entityId: params.entityId ?? null,
      isRead: false,
    });
  } catch (err) {
    console.warn('[Notifications] Failed to create notification:', err);
  }
}

export async function notifyAttendanceUpdated(params: {
  studentId: string;
  status: string;
  subjectId?: string | null;
  periodSlot?: string | null;
  attendanceDate: string;
  sessionId?: string;
  recordId?: string;
  source?: 'self_checkin' | 'qr_checkin' | 'staff_assisted' | 'admin_correction' | 'correction_approved';
}): Promise<void> {
  try {
    let subjectLabel =
      params.periodSlot === 'afternoon'
        ? 'Afternoon Roll Call'
        : params.periodSlot === 'morning'
          ? 'Morning Roll Call'
          : 'Class Session';

    if (params.subjectId) {
      const [subj] = await db
        .select({ code: subjects.code, name: subjects.name })
        .from(subjects)
        .where(eq(subjects.id, params.subjectId))
        .limit(1);
      if (subj) {
        subjectLabel = `${subj.code} (${subj.name})`;
      }
    }

    const statusUpper = params.status.toUpperCase();
    const sourceSuffix =
      params.source === 'staff_assisted'
        ? ' by faculty'
        : params.source === 'admin_correction'
          ? ' by administration'
          : params.source === 'correction_approved'
            ? ' (correction request approved)'
            : '';

    await createUserNotification({
      recipientId: params.studentId,
      type: 'attendance_updated',
      title: 'Attendance Updated',
      message: `Your attendance for ${subjectLabel} on ${params.attendanceDate} is marked ${statusUpper}${sourceSuffix}.`,
      entityType: 'attendance_record',
      entityId: params.recordId ?? params.sessionId,
    });
  } catch (err) {
    console.warn('[Notifications] notifyAttendanceUpdated failed:', err);
  }
}

export async function notifyClassRescheduled(params: {
  sessionId: string;
  classId: string;
  departmentId: string;
  subjectId?: string | null;
  periodSlot?: string | null;
  oldDate: string;
  oldStartTime: string;
  oldEndTime: string;
  newDate: string;
  newStartTime: string;
  newEndTime: string;
  statusChangedTo?: 'cancelled' | 'rescheduled';
  reason?: string | null;
  actorId?: string | null;
}): Promise<number> {
  try {
    const [clsRows, subjRows, studentRows, staffRows] = await Promise.all([
      db
        .select({ displayName: classes.displayName })
        .from(classes)
        .where(eq(classes.id, params.classId))
        .limit(1),
      params.subjectId
        ? db
            .select({ code: subjects.code, name: subjects.name })
            .from(subjects)
            .where(eq(subjects.id, params.subjectId))
            .limit(1)
        : Promise.resolve([]),
      db
        .select({ studentId: studentEnrollments.studentId })
        .from(studentEnrollments)
        .where(and(eq(studentEnrollments.classId, params.classId), eq(studentEnrollments.isActive, true))),
      db
        .select({
          staffId: staffAssignments.staffId,
          classId: staffAssignments.classId,
        })
        .from(staffAssignments)
        .where(
          and(
            eq(staffAssignments.departmentId, params.departmentId),
            eq(staffAssignments.isActive, true)
          )
        ),
    ]);

    const className = clsRows[0]?.displayName || 'Your Class';
    const subjectLabel = subjRows[0]
      ? `${subjRows[0].code} (${subjRows[0].name})`
      : params.periodSlot === 'afternoon'
        ? 'Afternoon Session'
        : params.periodSlot === 'morning'
          ? 'Morning Session'
          : 'Class Session';

    const recipientSet = new Set<string>();
    for (const s of studentRows) {
      recipientSet.add(s.studentId);
    }
    for (const st of staffRows) {
      if (!st.classId || st.classId === params.classId) {
        recipientSet.add(st.staffId);
      }
    }
    if (params.actorId) {
      recipientSet.delete(params.actorId);
    }

    if (recipientSet.size === 0) return 0;

    const isCancelled = params.statusChangedTo === 'cancelled';
    const title = isCancelled ? 'Class Session Cancelled' : 'Class Rescheduled';
    const reasonSuffix = params.reason?.trim() ? ` Reason: ${params.reason.trim()}` : '';
    const message = isCancelled
      ? `${className} · ${subjectLabel} on ${params.oldDate} (${params.oldStartTime}–${params.oldEndTime} IST) has been cancelled.${reasonSuffix}`
      : `${className} · ${subjectLabel} moved from ${params.oldDate} ${params.oldStartTime}–${params.oldEndTime} IST to ${params.newDate} ${params.newStartTime}–${params.newEndTime} IST.${reasonSuffix}`;

    const rows = Array.from(recipientSet).map((recipientId) => ({
      recipientId,
      type: 'class_rescheduled' as const,
      title,
      message,
      entityType: 'attendance_session',
      entityId: params.sessionId,
      isRead: false,
    }));

    await db.insert(userNotifications).values(rows);
    return rows.length;
  } catch (err) {
    console.warn('[Notifications] notifyClassRescheduled failed:', err);
    return 0;
  }
}
