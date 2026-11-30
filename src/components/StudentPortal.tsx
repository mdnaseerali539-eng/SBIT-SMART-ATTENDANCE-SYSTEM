import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { onAuthStateChanged } from 'firebase/auth';
import { collection, doc, onSnapshot, query, where } from 'firebase/firestore';
import {
  Calendar,
  CalendarOff,
  Camera,
  CheckCircle2,
  Clock,
  History,
  KeyRound,
  Loader2,
  LogOut,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
} from 'lucide-react';
import { auth, buildFirestoreErrorInfo, firestore, OperationType } from '../lib/firebase';
import { apiFetch, broadcastDataChange, subscribeDataChange } from '../lib/api';
import { AuthMeResponse } from '../types';
import { RefreshBar } from './RefreshBar';
import { NotificationBell } from './NotificationCenter';
import { pushNotificationToast } from '../lib/notifications';
import { AttendanceTrendChart } from './AttendanceTrendChart';
import { resolveCollegeLogoUrl } from '../lib/branding';

const CameraVerificationModal = lazy(() =>
  import('./CameraVerificationModal').then((m) => ({ default: m.CameraVerificationModal }))
);
const FaceCalibrationModal = lazy(() =>
  import('./FaceCalibrationModal').then((m) => ({ default: m.FaceCalibrationModal }))
);

interface StudentPortalProps {
  me: AuthMeResponse;
  initialBannerMsg?: string | null;
  onLogout: () => void;
}

interface DailySlotInfo {
  slot: 'morning' | 'afternoon';
  label: string;
  startTime: string;
  endTime: string;
  startTime12h: string;
  endTime12h: string;
  status: 'scheduled' | 'active' | 'closed' | 'cancelled';
  canMark: boolean;
  alreadyMarked: boolean;
  sessionId: string | null;
  sessionCode: string | null;
  message: string;
}

interface DayEvaluationInfo {
  dateIST: string;
  dayStatus: 'working_day' | 'special_working_day' | 'holiday' | 'closed_day' | 'non_working_weekday';
  isWorkingDay: boolean;
  isHoliday: boolean;
  holidayTitle: string | null;
  holidayReason: string | null;
  overrideTitle: string | null;
  overrideReason: string | null;
}

interface SummaryBlock {
  attendancePercentage: number;
  hasData?: boolean;
  message?: string | null;
  workingDays: number;
  presentDays: number;
  absentDays: number;
  totalSessions: number;
  presentSessions: number;
  absentSessions?: number;
}

interface StudentDashboardData {
  student: AuthMeResponse['profile'];
  todayIST?: string;
  todayDayEval?: DayEvaluationInfo;
  todaySchedule?: {
    dayEval: DayEvaluationInfo;
    morning: DailySlotInfo;
    afternoon: DailySlotInfo;
    remainingOpportunitiesToday: number;
  };
  enrollment: NonNullable<AuthMeResponse['enrollment']>;
  selectedSemesterId: string;
  viewingHistoricalSemester: boolean;
  availableSemesters: Array<{
    semesterId: string;
    semesterNumber: number;
    semesterLabel: string;
    yearLabel: string;
    classId: string;
    isCurrent: boolean;
  }>;
  academicHistory: Array<{
    id: string;
    semesterId: string;
    semesterNumber: number;
    semesterLabel: string;
    yearLabel: string;
    className: string;
    regulation: string;
    creditsEarned: number;
    activeBacklogs: number;
    resultStatus: string;
    attendancePercentage: number | null;
    status: string;
    recordedAtIST: string;
  }>;
  biometricStatus: AuthMeResponse['biometricStatus'];
  summary: SummaryBlock;
  currentSemesterSummary?: SummaryBlock;
  overallSummary?: SummaryBlock;
  subjectWise: Array<{
    subjectId: string;
    subjectCode: string;
    subjectName: string;
    present: number;
    absent?: number;
    total: number;
    percentage: number;
    hasData?: boolean;
    message?: string | null;
  }>;
  calendar: Array<{
    date: string;
    status: 'present' | 'absent' | 'partial';
    sessions: number;
    present: number;
  }>;
  holidays?: Array<{
    id: string;
    title: string;
    startDate: string;
    endDate: string;
    reason: string | null;
  }>;
  calendarOverrides?: Array<{
    id: string;
    overrideDate: string;
    overrideType: 'working_day' | 'closed_day';
    title: string;
    reason: string | null;
  }>;
  activeSessions: Array<{
    id: string;
    sessionCode: string;
    subjectCode: string;
    subjectName: string;
    sessionDate: string;
    startTime: string;
    endTime: string;
    periodSlot: string;
    alreadyMarked: boolean;
  }>;
  recentRecords: Array<{
    id: string;
    sessionCode: string;
    subjectCode: string;
    subjectName: string;
    attendanceDate: string;
    markedAtIST: string;
    status: string;
    verificationMethod: string;
    verificationResult?: string;
    faceConfidence?: number | null;
    livenessPassed?: boolean;
    geofenceDistanceM?: number | null;
  }>;
  collegeSettings: AuthMeResponse['collegeSettings'];
}

export const StudentPortal: React.FC<StudentPortalProps> = ({
  me,
  initialBannerMsg = null,
  onLogout,
}) => {
  const [tab, setTab] = useState<'overview' | 'calendar' | 'biometrics'>('overview');
  const [data, setData] = useState<StudentDashboardData | null>(null);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [lastUpdatedAt, setLastUpdatedAt] = useState<Date | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [bannerMsg, setBannerMsg] = useState<string | null>(initialBannerMsg);
  const hasDataRef = useRef(false);

  useEffect(() => {
    if (initialBannerMsg) setBannerMsg(initialBannerMsg);
  }, [initialBannerMsg]);

  const [cameraModal, setCameraModal] = useState<{
    mode: 'enroll' | 'verify' | 'test';
    sessionId?: string;
    sessionLabel?: string;
  } | null>(null);
  const [showCalibrationModal, setShowCalibrationModal] = useState(false);

  const [calendarMonth, setCalendarMonth] = useState(() =>
    new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
    }).format(new Date())
  );

  const [selectedSemFilter, setSelectedSemFilter] = useState<string>('');
  const [newPassword, setNewPassword] = useState('');
  const [pwdMsg, setPwdMsg] = useState<string | null>(null);

  const loadDashboard = useCallback(async () => {
    if (!hasDataRef.current) {
      setLoading(true);
    }
    setSyncing(true);
    setError(null);
    try {
      const qs = selectedSemFilter
        ? `?semesterId=${encodeURIComponent(selectedSemFilter)}`
        : '';
      const res = await apiFetch<StudentDashboardData>(`/api/student/dashboard${qs}`, {
        cache: 'no-store',
      });
      hasDataRef.current = true;
      setData(res);
      setLastUpdatedAt(new Date());
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load student dashboard.');
    } finally {
      setLoading(false);
      setSyncing(false);
    }
  }, [selectedSemFilter]);

  const handleSyncNow = useCallback(async () => {
    await loadDashboard();
  }, [loadDashboard]);

  useEffect(() => {
    loadDashboard();
  }, [loadDashboard]);

  useEffect(() => {
    return subscribeDataChange((type) => {
      if (type === 'ATTENDANCE_MARKED' || type === 'SETTINGS_UPDATED' || type === 'DATA_UPDATED') {
        void loadDashboard();
      }
    });
  }, [loadDashboard]);

  const loadDashboardRef = useRef(loadDashboard);
  loadDashboardRef.current = loadDashboard;

  useEffect(() => {
    const studentEmail = me.profile.email.toLowerCase().trim();
    let unsubSnapshots: Array<() => void> = [];
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    let lastTriggeredAt = 0;
    const mountedAt = Date.now();

    const scheduleLiveRefresh = () => {
      const now = Date.now();
      const elapsed = now - lastTriggeredAt;
      const delay = elapsed >= 15000 ? 1200 : Math.max(1200, 15000 - elapsed);
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        lastTriggeredAt = Date.now();
        void loadDashboardRef.current();
      }, delay);
    };

    const clearOwnedListeners = () => {
      for (const u of unsubSnapshots) u();
      unsubSnapshots = [];
    };

    let firstCatalog = true;
    const unsubCatalog = onSnapshot(
      doc(firestore, 'systemCatalog', 'college'),
      (snap) => {
        if (firstCatalog) {
          firstCatalog = false;
          return;
        }
        if (snap.metadata.hasPendingWrites || Date.now() - mountedAt < 2500) {
          return;
        }
        scheduleLiveRefresh();
      },
      (err) => {
        console.warn(
          'Student catalog listener warning:',
          JSON.stringify(buildFirestoreErrorInfo(err, OperationType.GET, 'systemCatalog/college'))
        );
      }
    );

    const attachOwnedListeners = (fbEmail: string | null, emailVerified: boolean) => {
      clearOwnedListeners();
      if (!emailVerified || fbEmail !== studentEmail) {
        return;
      }
      const attachedAt = Date.now();

      const ownedQueries = [
        {
          path: 'users',
          q: query(collection(firestore, 'users'), where('email', '==', studentEmail)),
        },
        {
          path: 'studentEnrollments',
          q: query(collection(firestore, 'studentEnrollments'), where('studentEmail', '==', studentEmail)),
        },
        {
          path: 'biometricTemplates',
          q: query(collection(firestore, 'biometricTemplates'), where('studentEmail', '==', studentEmail)),
        },
        {
          path: 'attendanceRecords',
          q: query(collection(firestore, 'attendanceRecords'), where('studentEmail', '==', studentEmail)),
        },
        {
          path: 'attendanceCorrections',
          q: query(collection(firestore, 'attendanceCorrections'), where('studentEmail', '==', studentEmail)),
        },
      ];

      for (const item of ownedQueries) {
        let isFirst = true;
        unsubSnapshots.push(
          onSnapshot(
            item.q,
            (snap) => {
              if (isFirst) {
                isFirst = false;
                return;
              }
              if (snap.metadata.hasPendingWrites || Date.now() - attachedAt < 2500) {
                return;
              }
              scheduleLiveRefresh();
            },
            (err) => {
              console.warn(
                `Student listener warning (${item.path}):`,
                JSON.stringify(buildFirestoreErrorInfo(err, OperationType.LIST, item.path))
              );
            }
          )
        );
      }
    };

    const unsubAuth = onAuthStateChanged(auth, (fbUser) => {
      const fbEmail = fbUser?.email?.toLowerCase().trim() || null;
      attachOwnedListeners(fbEmail, Boolean(fbUser?.emailVerified));
    });

    return () => {
      unsubCatalog();
      unsubAuth();
      clearOwnedListeners();
      if (debounceTimer) clearTimeout(debounceTimer);
    };
  }, [me.profile.email]);

  async function handleDeleteBiometrics() {
    setError(null);
    setBannerMsg(null);
    try {
      const res = await apiFetch<{ message: string }>('/api/student/biometrics', {
        method: 'DELETE',
      });
      setBannerMsg(res.message);
      loadDashboard();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to remove biometric template.');
    }
  }

  async function handleAssistedFallback(
    sessionId: string,
    reason: string,
    requestType: 'location_bypass' | 'liveness_assisted'
  ) {
    try {
      const res = await apiFetch<{ message: string }>('/api/student/attendance/override-request', {
        method: 'POST',
        body: JSON.stringify({ sessionId, reason, requestType }),
      });
      setCameraModal(null);
      setBannerMsg(res.message);
      loadDashboard();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to submit verification request.');
    }
  }

  async function handleUpdatePassword(e: React.FormEvent) {
    e.preventDefault();
    setPwdMsg(null);
    try {
      const res = await apiFetch<{ message: string }>('/api/auth/set-password', {
        method: 'POST',
        body: JSON.stringify({ password: newPassword }),
      });
      setNewPassword('');
      setPwdMsg(res.message);
    } catch (err) {
      setPwdMsg(err instanceof Error ? err.message : 'Failed to save password.');
    }
  }

  const calendarDays = useMemo(() => {
    const [yrStr, moStr] = calendarMonth.split('-');
    const year = Number(yrStr);
    const month = Number(moStr) - 1;
    const firstDay = new Date(year, month, 1).getDay();
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const map = new Map((data?.calendar || []).map((c) => [c.date, c]));
    const overrideMap = new Map(
      (data?.calendarOverrides || []).map((o) => [o.overrideDate, o])
    );
    const workingWeekdays = data?.collegeSettings?.workingWeekdays ?? [1, 2, 3, 4, 5, 6];
    const holidayList = data?.holidays || [];

    const cells: Array<{
      day: number | null;
      dateStr?: string;
      status?: 'present' | 'absent' | 'partial';
      holidayTitle?: string | null;
      overrideType?: 'working_day' | 'closed_day' | null;
      overrideTitle?: string | null;
      isOffDay?: boolean;
    }> = [];
    for (let i = 0; i < firstDay; i++) cells.push({ day: null });
    for (let d = 1; d <= daysInMonth; d++) {
      const ds = `${yrStr}-${moStr}-${String(d).padStart(2, '0')}`;
      const weekday = new Date(Date.UTC(year, month, d)).getUTCDay();
      const holiday = holidayList.find((h) => h.startDate <= ds && h.endDate >= ds);
      const override = overrideMap.get(ds);
      const isOffDay =
        !holiday &&
        override?.overrideType !== 'working_day' &&
        (!workingWeekdays.includes(weekday) || override?.overrideType === 'closed_day');

      cells.push({
        day: d,
        dateStr: ds,
        status: map.get(ds)?.status,
        holidayTitle: holiday?.title ?? null,
        overrideType: override?.overrideType ?? null,
        overrideTitle: override?.title ?? null,
        isOffDay,
      });
    }
    return cells;
  }, [calendarMonth, data]);

  const collegeName =
    data?.collegeSettings?.collegeName ||
    me.collegeSettings?.collegeName ||
    'Swarna Bharathi Institute of Science and Technology';

  const summaryHasData =
    data?.summary.hasData !== undefined
      ? data.summary.hasData
      : (data?.summary.totalSessions ?? 0) > 0;
  const overallBlock = data?.overallSummary ?? data?.summary;
  const overallHasData =
    overallBlock?.hasData !== undefined
      ? overallBlock.hasData
      : (overallBlock?.totalSessions ?? 0) > 0;

  return (
    <div className="min-h-screen bg-transparent flex flex-col">
      {/* Top Bar */}
      <header className="bg-white/85 backdrop-blur-[2px] border-b border-slate-200 px-4 sm:px-8 py-3.5 flex items-center justify-between gap-4">
        <div className="flex items-center gap-3 min-w-0">
          <img
            src={resolveCollegeLogoUrl(
              data?.collegeSettings?.logoUrl || me.collegeSettings?.logoUrl
            )}
            alt="Swarna Bharathi Institute of Science and Technology Official Logo"
            referrerPolicy="no-referrer"
            className="official-logo-hd h-12 w-12 sm:h-14 sm:w-14 rounded-xl object-contain border border-slate-200 bg-white p-0.5 shadow-xs shrink-0"
          />
          <div className="min-w-0">
            <div className="text-sm font-bold text-slate-900 truncate">{collegeName}</div>
            <div className="text-xs text-slate-500 truncate">
              Student Portal · {me.profile.fullName} ({me.profile.rollNumber})
            </div>
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <NotificationBell
            userId={me.profile.id}
            refreshSignal={lastUpdatedAt ? lastUpdatedAt.getTime() : 0}
          />
          <button
            type="button"
            onClick={handleSyncNow}
            disabled={syncing || loading}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-blue-700 bg-blue-50 border border-blue-200 rounded-lg hover:bg-blue-100 disabled:opacity-60 whitespace-nowrap"
          >
            {syncing || loading ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <RefreshCw className="h-3.5 w-3.5" />
            )}
            Sync Now
          </button>
          <button
            type="button"
            onClick={onLogout}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-300 rounded-lg hover:bg-slate-100 whitespace-nowrap"
          >
            <LogOut className="h-3.5 w-3.5" />
            Sign Out
          </button>
        </div>
      </header>

      {/* Navigation Tabs */}
      <div className="bg-white/85 backdrop-blur-[2px] border-b border-slate-200 px-4 sm:px-8">
        <nav className="flex items-center gap-2 py-2 overflow-x-auto">
          {[
            { id: 'overview', label: 'Attendance & Sessions' },
            { id: 'calendar', label: 'Monthly Calendar & Subjects' },
            { id: 'biometrics', label: 'Face Enrollment & Security' },
          ].map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setTab(item.id as typeof tab)}
              className={`px-3.5 py-2 text-xs font-medium rounded-lg whitespace-nowrap transition-colors ${
                tab === item.id
                  ? 'bg-slate-900 text-white'
                  : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
              }`}
            >
              {item.label}
            </button>
          ))}
        </nav>
      </div>

      <main className="mx-auto w-full max-w-6xl flex-1 p-4 sm:p-8 space-y-6">
        <RefreshBar
          label="Student Dashboard Sync"
          lastUpdatedAt={lastUpdatedAt}
          isRefreshing={syncing || loading}
          onRefresh={handleSyncNow}
          defaultAutoRefreshSeconds={30}
        />
        {bannerMsg && (
          <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-xs font-medium text-emerald-800 flex items-center justify-between gap-2">
            <span>{bannerMsg}</span>
            <button type="button" onClick={() => setBannerMsg(null)} className="underline">
              Dismiss
            </button>
          </div>
        )}
        {error && (
          <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-xs font-medium text-red-800">
            {error}
          </div>
        )}

        {loading && !data ? (
          <div className="bg-white/80 backdrop-blur-[2px] border border-slate-200 rounded-xl p-8 text-center text-sm text-slate-500">
            Loading your academic profile and attendance records...
          </div>
        ) : data ? (
          <>
            {tab === 'overview' && (
              <div className="space-y-6">
                {/* Profile Strip */}
                <div className="bg-white/80 backdrop-blur-[2px] border border-slate-200 rounded-xl p-5 flex flex-wrap items-center justify-between gap-4">
                  <div className="space-y-1">
                    <h2 className="text-lg font-bold text-slate-900">{data.student.fullName}</h2>
                    <p className="text-xs text-slate-600">
                      Roll No: <span className="font-mono-tabular font-semibold">{data.enrollment.rollNumber}</span>
                      {' · '}
                      {data.enrollment.departmentCode}
                      {' · '}
                      {data.enrollment.yearLabel}
                      {' · '}
                      {data.enrollment.semesterLabel}
                      {' · '}
                      {data.enrollment.className}
                    </p>
                    <p className="text-[11px] text-slate-500">
                      JNTUH Reg: <span className="font-semibold text-slate-700">{data.enrollment.regulation || 'R22'}</span>
                      {' · '}
                      Credits Earned: <span className="font-mono-tabular font-semibold text-slate-700">{data.enrollment.creditsEarned ?? 0}</span>
                      {' · '}
                      Backlogs: <span className="font-mono-tabular font-semibold text-slate-700">{data.enrollment.activeBacklogs ?? 0}</span>
                      {' · '}
                      Standing: <span className="uppercase font-semibold text-slate-700">{data.enrollment.academicStanding || 'active'}</span>
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-3">
                    {data.availableSemesters && data.availableSemesters.length > 0 && (
                      <div className="flex items-center gap-2 text-xs">
                        <History className="h-3.5 w-3.5 text-slate-500" />
                        <label htmlFor="student-sem-filter" className="text-slate-600 font-medium">
                          Semester View:
                        </label>
                        <select
                          id="student-sem-filter"
                          value={data.selectedSemesterId || data.enrollment.semesterId}
                          onChange={(e) => setSelectedSemFilter(e.target.value)}
                          className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-800"
                        >
                          {data.availableSemesters.map((s) => (
                            <option key={s.semesterId} value={s.semesterId}>
                              {s.yearLabel} · {s.semesterLabel}
                              {s.isCurrent ? ' (Current)' : ' (History)'}
                            </option>
                          ))}
                        </select>
                      </div>
                    )}
                    {!data.biometricStatus.enrolled ? (
                      <button
                        type="button"
                        onClick={() => setCameraModal({ mode: 'enroll' })}
                        className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800"
                      >
                        <Camera className="h-4 w-4" />
                        {data.biometricStatus.reEnrollRequired
                          ? 'Re-Create Face ID (Security Upgrade)'
                          : 'Create Face ID First'}
                      </button>
                    ) : (
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-700">
                          <ShieldCheck className="h-4 w-4" />
                          Face ID:{' '}
                          <span className="font-mono-tabular font-bold">
                            {data.biometricStatus.faceId || 'Active'}
                          </span>
                        </span>
                        <button
                          type="button"
                          onClick={() => setCameraModal({ mode: 'test' })}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 border border-slate-300 rounded-lg hover:bg-slate-200"
                        >
                          <Camera className="h-3.5 w-3.5" />
                          Check Face ID Match
                        </button>
                      </div>
                    )}
                  </div>
                </div>

                {!data.biometricStatus.enrolled && data.biometricStatus.reEnrollRequired && (
                  <div className="rounded-xl border border-amber-300 bg-amber-50 px-5 py-3.5 flex flex-wrap items-center justify-between gap-3 text-xs text-amber-950">
                    <div>
                      <span className="font-bold">Biometric Security Upgrade Required:</span> Your
                      previous face template was retired to prevent lookalike or family member false
                      matches. Please complete a quick 3-sample live face re-enrollment before marking
                      attendance.
                    </div>
                    <button
                      type="button"
                      onClick={() => setCameraModal({ mode: 'enroll' })}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 shrink-0"
                    >
                      <Camera className="h-3.5 w-3.5" />
                      Re-Enroll Face Now
                    </button>
                  </div>
                )}

                {/* Holiday / Non-Working Day Notice */}
                {data.todayDayEval?.isHoliday && (
                  <div className="rounded-xl border border-amber-300 bg-amber-50 px-5 py-4 flex items-start gap-3 text-xs text-amber-950">
                    <CalendarOff className="h-5 w-5 text-amber-700 shrink-0 mt-0.5" />
                    <div className="space-y-1">
                      <div className="font-bold text-sm">
                        Today is a holiday: {data.todayDayEval.holidayTitle}. Attendance sessions are unavailable.
                      </div>
                      {data.todayDayEval.holidayReason && (
                        <div className="text-amber-900">
                          Reason: {data.todayDayEval.holidayReason}
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {!data.todayDayEval?.isHoliday && data.todayDayEval && !data.todayDayEval.isWorkingDay && (
                  <div className="rounded-xl border border-slate-300 bg-slate-100 px-5 py-3.5 text-xs text-slate-800">
                    <span className="font-semibold">
                      {data.todayDayEval.dayStatus === 'closed_day'
                        ? `Campus Closed (${data.todayDayEval.overrideTitle || 'Administrative Closure'})`
                        : 'Non-Working Day'}
                      :
                    </span>{' '}
                    Daily attendance sessions are not scheduled today ({data.todayDayEval.dateIST} IST).
                    {data.todayDayEval.overrideReason ? ` · ${data.todayDayEval.overrideReason}` : ''}
                  </div>
                )}

                {data.viewingHistoricalSemester && (
                  <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-900 flex flex-wrap items-center justify-between gap-2">
                    <span>
                      Viewing preserved historical attendance records for the selected previous semester. Your current active enrollment is{' '}
                      <span className="font-semibold">
                        {data.enrollment.yearLabel} · {data.enrollment.semesterLabel}
                      </span>
                      .
                    </span>
                    <button
                      type="button"
                      onClick={() => setSelectedSemFilter(data.enrollment.semesterId)}
                      className="font-semibold underline text-amber-950"
                    >
                      Return to Current Semester
                    </button>
                  </div>
                )}

                {/* KPI Strip */}
                <div className="grid grid-cols-2 lg:grid-cols-5 gap-4">
                  <div className="bg-white/80 backdrop-blur-[2px] border border-slate-200 rounded-xl p-4">
                    <div className="text-xs text-slate-500">
                      {data.viewingHistoricalSemester ? 'Selected Sem Attendance' : 'Current Sem Attendance'}
                    </div>
                    {summaryHasData ? (
                      <div className="text-2xl font-bold text-slate-900 mt-1 tabular-nums">
                        {data.summary.attendancePercentage}%
                      </div>
                    ) : (
                      <div className="text-xs font-semibold text-slate-600 mt-2">
                        {data.summary.message || 'No attendance data available'}
                      </div>
                    )}
                    <div className="text-[11px] text-slate-400 mt-1 font-mono-tabular">
                      {data.summary.presentSessions} / {data.summary.totalSessions} completed sessions
                    </div>
                  </div>
                  <div className="bg-white/80 backdrop-blur-[2px] border border-slate-200 rounded-xl p-4">
                    <div className="text-xs text-slate-500">Overall Attendance</div>
                    {overallHasData && overallBlock ? (
                      <div className="text-2xl font-bold text-slate-900 mt-1 tabular-nums">
                        {overallBlock.attendancePercentage}%
                      </div>
                    ) : (
                      <div className="text-xs font-semibold text-slate-600 mt-2">
                        {overallBlock?.message || 'No attendance data available'}
                      </div>
                    )}
                    <div className="text-[11px] text-slate-400 mt-1 font-mono-tabular">
                      {overallBlock?.presentSessions ?? 0} / {overallBlock?.totalSessions ?? 0} cumulative
                    </div>
                  </div>
                  <div className="bg-white/80 backdrop-blur-[2px] border border-slate-200 rounded-xl p-4">
                    <div className="text-xs text-slate-500">Working Days</div>
                    <div className="text-2xl font-bold text-slate-900 mt-1 tabular-nums">
                      {data.summary.workingDays}
                    </div>
                  </div>
                  <div className="bg-white/80 backdrop-blur-[2px] border border-slate-200 rounded-xl p-4">
                    <div className="text-xs text-slate-500">Present Days</div>
                    <div className="text-2xl font-bold text-emerald-700 mt-1 tabular-nums">
                      {data.summary.presentDays}
                    </div>
                  </div>
                  <div className="bg-white/80 backdrop-blur-[2px] border border-slate-200 rounded-xl p-4">
                    <div className="text-xs text-slate-500">Absent Sessions</div>
                    <div className="text-2xl font-bold text-red-700 mt-1 tabular-nums">
                      {data.summary.absentSessions ?? data.summary.absentDays}
                    </div>
                  </div>
                </div>

                {/* D3.js Semester Attendance Trend & Eligibility Chart */}
                {(() => {
                  const activeSem = data.availableSemesters?.find(
                    (s) => s.semesterId === data.selectedSemesterId
                  );
                  const semLabel = activeSem
                    ? `${activeSem.yearLabel} · ${activeSem.semesterLabel}`
                    : `${data.enrollment.yearLabel} · ${data.enrollment.semesterLabel}`;
                  return (
                    <AttendanceTrendChart
                      calendar={data.calendar || []}
                      currentPercentage={data.summary.attendancePercentage}
                      presentSessions={data.summary.presentSessions}
                      totalSessions={data.summary.totalSessions}
                      semesterLabel={semLabel}
                      viewingHistoricalSemester={data.viewingHistoricalSemester}
                    />
                  );
                })()}

                {/* Today's Automatic Daily Attendance Schedule (Morning & Afternoon IST) */}
                {data.todaySchedule && (
                  <div className="bg-white/80 backdrop-blur-[2px] border border-slate-200 rounded-xl p-5 space-y-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <h3 className="text-base font-bold text-slate-900">
                          Today&apos;s Automatic Daily Sessions (IST)
                        </h3>
                        <p className="text-xs text-slate-500">
                          Date: {data.todaySchedule.dayEval.dateIST} · Remaining attendance opportunities today:{' '}
                          <span className="font-mono-tabular font-semibold text-slate-800">
                            {data.todaySchedule.remainingOpportunitiesToday}
                          </span>
                        </p>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                      {[data.todaySchedule.morning, data.todaySchedule.afternoon].map((slot) => (
                        <div
                          key={slot.slot}
                          className={`rounded-xl border p-4 flex flex-col justify-between gap-3 ${
                            slot.status === 'active'
                              ? 'border-blue-300 bg-blue-50/40'
                              : slot.alreadyMarked
                                ? 'border-emerald-200 bg-emerald-50/40'
                                : 'border-slate-200 bg-slate-50/60'
                          }`}
                        >
                          <div className="space-y-1.5">
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-sm font-bold text-slate-900">{slot.label}</span>
                              <span
                                className={`text-[11px] font-bold uppercase px-2 py-0.5 rounded ${
                                  slot.alreadyMarked
                                    ? 'bg-emerald-100 text-emerald-800'
                                    : slot.status === 'active'
                                      ? 'bg-blue-100 text-blue-800'
                                      : slot.status === 'scheduled'
                                        ? 'bg-slate-200 text-slate-800'
                                        : slot.status === 'cancelled'
                                          ? 'bg-amber-100 text-amber-800'
                                          : 'bg-slate-200 text-slate-600'
                                }`}
                              >
                                {slot.alreadyMarked ? 'MARKED' : slot.status}
                              </span>
                            </div>
                            <div className="text-xs text-slate-600 font-mono-tabular flex items-center gap-1.5">
                              <Clock className="h-3.5 w-3.5" />
                              {slot.startTime12h} – {slot.endTime12h} IST
                            </div>
                            <p className="text-xs font-medium text-slate-800 pt-1">{slot.message}</p>
                          </div>

                          {slot.canMark && slot.sessionId && (
                            <button
                              type="button"
                              onClick={() => {
                                if (!data.biometricStatus.enrolled) {
                                  setCameraModal({ mode: 'enroll' });
                                  return;
                                }
                                setCameraModal({
                                  mode: 'verify',
                                  sessionId: slot.sessionId!,
                                  sessionLabel: `${slot.label} (${slot.startTime12h}–${slot.endTime12h} IST)`,
                                });
                              }}
                              className="inline-flex items-center justify-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-blue-700 rounded-lg hover:bg-blue-800"
                            >
                              <Camera className="h-4 w-4" />
                              {data.biometricStatus.enrolled
                                ? `Mark ${slot.label} (Camera)`
                                : 'Enroll Face to Mark'}
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Active Attendance Sessions (includes staff-created or auto active sessions) */}
                <div className="bg-white/80 backdrop-blur-[2px] border border-slate-200 rounded-xl p-5 space-y-4">
                  <div className="flex items-center justify-between">
                    <div>
                      <h3 className="text-base font-bold text-slate-900">Mark Attendance</h3>
                      <p className="text-xs text-slate-500">
                        Active sessions open for {data.enrollment.className}
                      </p>
                    </div>
                  </div>

                  {data.activeSessions.length === 0 ? (
                    <div className="rounded-lg border border-slate-200 bg-slate-50 p-5 text-center text-xs text-slate-600">
                      {data.todayDayEval?.isHoliday
                        ? `Today is a holiday: ${data.todayDayEval.holidayTitle}. Attendance sessions are unavailable.`
                        : 'No active attendance session is available for your class.'}
                    </div>
                  ) : (
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                      {data.activeSessions.map((ses) => (
                        <div
                          key={ses.id}
                          className="rounded-xl border border-slate-200 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                        >
                          <div className="space-y-1">
                            <div className="text-sm font-semibold text-slate-900">
                              {ses.subjectCode || 'DAILY'} · {ses.subjectName || 'Daily Session'}
                            </div>
                            <div className="text-xs text-slate-500 font-mono-tabular flex items-center gap-2">
                              <Clock className="h-3.5 w-3.5" />
                              {ses.sessionDate} · {ses.startTime} – {ses.endTime} IST
                            </div>
                          </div>
                          {ses.alreadyMarked ? (
                            <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-700">
                              <CheckCircle2 className="h-4 w-4" />
                              Attendance has already been marked for this session.
                            </span>
                          ) : (
                            <button
                              type="button"
                              onClick={() => {
                                if (!data.biometricStatus.enrolled) {
                                  setCameraModal({ mode: 'enroll' });
                                  return;
                                }
                                setCameraModal({
                                  mode: 'verify',
                                  sessionId: ses.id,
                                  sessionLabel: `${ses.subjectCode || 'DAILY'} · ${ses.subjectName || 'Daily Session'} (${ses.startTime}–${ses.endTime} IST)`,
                                });
                              }}
                              className="inline-flex items-center justify-center gap-2 px-4 py-2 text-xs font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800 whitespace-nowrap"
                            >
                              <Camera className="h-4 w-4" />
                              {data.biometricStatus.enrolled
                                ? 'Mark Attendance (Camera)'
                                : 'Enroll Face to Mark'}
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Recent Read-Only Attendance Log */}
                <div className="bg-white/80 backdrop-blur-[2px] border border-slate-200 rounded-xl overflow-hidden">
                  <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
                    <h3 className="text-sm font-bold text-slate-900">Attendance History (Read-Only)</h3>
                    <span className="text-xs text-slate-500">Indian Standard Time (IST)</span>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                        <tr>
                          <th className="px-4 py-3 font-semibold">Subject / Session Type</th>
                          <th className="px-4 py-3 font-semibold">Session</th>
                          <th className="px-4 py-3 font-semibold">Timestamp (IST)</th>
                          <th className="px-4 py-3 font-semibold">Verification</th>
                          <th className="px-4 py-3 font-semibold text-right">Status</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {data.recentRecords.length === 0 ? (
                          <tr>
                            <td colSpan={5} className="px-4 py-6 text-center text-slate-500">
                              No attendance records yet.
                            </td>
                          </tr>
                        ) : (
                          data.recentRecords.map((r) => (
                            <tr key={r.id}>
                              <td className="px-4 py-2.5 font-medium text-slate-900">
                                {r.subjectCode || 'DAILY'} · {r.subjectName || 'Daily Roll Call'}
                              </td>
                              <td className="px-4 py-2.5 font-mono-tabular text-slate-600">
                                {r.sessionCode}
                              </td>
                              <td className="px-4 py-2.5 font-mono-tabular text-slate-600">
                                {r.markedAtIST}
                              </td>
                              <td className="px-4 py-2.5 text-slate-600">
                                <div className="font-medium text-slate-800">{r.verificationMethod}</div>
                                <div className="text-[11px] text-slate-500 font-mono-tabular">
                                  {[
                                    typeof r.faceConfidence === 'number'
                                      ? `Face ${Math.round(r.faceConfidence * 100)}%`
                                      : null,
                                    r.livenessPassed ? 'Blink Verified' : null,
                                    typeof r.geofenceDistanceM === 'number'
                                      ? `${Math.round(r.geofenceDistanceM)}m GPS`
                                      : null,
                                  ]
                                    .filter(Boolean)
                                    .join(' · ') || r.verificationResult || 'Recorded'}
                                </div>
                              </td>
                              <td className="px-4 py-2.5 text-right font-semibold">
                                <span
                                  className={
                                    r.status === 'present'
                                      ? 'text-emerald-700'
                                      : r.status === 'excused'
                                        ? 'text-blue-700'
                                        : 'text-red-700'
                                  }
                                >
                                  {r.status.toUpperCase()}
                                </span>
                              </td>
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>

                {/* Previous Semester Progression History */}
                {data.academicHistory && data.academicHistory.length > 0 && (
                  <div className="bg-white/80 backdrop-blur-[2px] border border-slate-200 rounded-xl overflow-hidden">
                    <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
                      <h3 className="text-sm font-bold text-slate-900">
                        Previous Semester Academic Progression History
                      </h3>
                      <span className="text-xs text-slate-500">
                        Select any semester above to inspect its attendance
                      </span>
                    </div>
                    <div className="overflow-x-auto">
                      <table className="w-full text-left text-xs">
                        <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                          <tr>
                            <th className="px-4 py-3 font-semibold">Academic Year & Semester</th>
                            <th className="px-4 py-3 font-semibold">Class</th>
                            <th className="px-4 py-3 font-semibold">Regulation</th>
                            <th className="px-4 py-3 font-semibold text-right">Attendance %</th>
                            <th className="px-4 py-3 font-semibold text-right">Credits / Backlogs</th>
                            <th className="px-4 py-3 font-semibold">Result & Status</th>
                            <th className="px-4 py-3 font-semibold text-right">Action</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {data.academicHistory.map((h) => (
                            <tr key={h.id}>
                              <td className="px-4 py-2.5 font-medium text-slate-900">
                                {h.yearLabel} · {h.semesterLabel}
                              </td>
                              <td className="px-4 py-2.5 text-slate-600">{h.className}</td>
                              <td className="px-4 py-2.5 font-mono-tabular">{h.regulation}</td>
                              <td className="px-4 py-2.5 text-right font-mono-tabular font-semibold">
                                {h.attendancePercentage !== null ? `${h.attendancePercentage}%` : '—'}
                              </td>
                              <td className="px-4 py-2.5 text-right font-mono-tabular">
                                {h.creditsEarned} cr · {h.activeBacklogs} backlog(s)
                              </td>
                              <td className="px-4 py-2.5 uppercase font-semibold text-[11px]">
                                {h.resultStatus.replace(/_/g, ' ')} ({h.status.replace(/_/g, ' ')})
                              </td>
                              <td className="px-4 py-2.5 text-right">
                                <button
                                  type="button"
                                  onClick={() => setSelectedSemFilter(h.semesterId)}
                                  className="text-blue-700 hover:underline font-medium"
                                >
                                  View Attendance
                                </button>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}
              </div>
            )}

            {tab === 'calendar' && (
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
                <div className="lg:col-span-7 bg-white/80 backdrop-blur-[2px] border border-slate-200 rounded-xl p-5 space-y-4">
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2">
                      <Calendar className="h-4 w-4 text-slate-600" />
                      <h3 className="text-base font-bold text-slate-900">Monthly Attendance Calendar</h3>
                    </div>
                    <input
                      type="month"
                      value={calendarMonth}
                      onChange={(e) => setCalendarMonth(e.target.value)}
                      className="rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs"
                    />
                  </div>

                  <div className="grid grid-cols-7 gap-1.5 text-center text-xs font-semibold text-slate-500">
                    {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((d) => (
                      <div key={d} className="py-1">
                        {d}
                      </div>
                    ))}
                  </div>

                  <div className="grid grid-cols-7 gap-1.5">
                    {calendarDays.map((cell, idx) =>
                      cell.day === null ? (
                        <div key={`empty-${idx}`} className="h-16 rounded-lg bg-slate-50/50" />
                      ) : (
                        <div
                          key={cell.dateStr}
                          title={
                            cell.holidayTitle
                              ? `Holiday: ${cell.holidayTitle}`
                              : cell.overrideTitle || undefined
                          }
                          className={`h-16 rounded-lg border p-1.5 flex flex-col justify-between text-xs ${
                            cell.holidayTitle
                              ? 'border-amber-300 bg-amber-50 text-amber-950'
                              : cell.status === 'present'
                                ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
                                : cell.status === 'partial'
                                  ? 'border-amber-200 bg-amber-50 text-amber-900'
                                  : cell.status === 'absent'
                                    ? 'border-red-200 bg-red-50 text-red-900'
                                    : cell.isOffDay
                                      ? 'border-slate-200 bg-slate-100 text-slate-500'
                                      : 'border-slate-200 bg-white text-slate-600'
                          }`}
                        >
                          <span className="font-mono-tabular font-semibold">{cell.day}</span>
                          <span className="text-[10px] font-medium truncate capitalize">
                            {cell.holidayTitle
                              ? `Holiday: ${cell.holidayTitle}`
                              : cell.status
                                ? cell.status
                                : cell.isOffDay
                                  ? cell.overrideTitle || 'Off'
                                  : '-'}
                          </span>
                        </div>
                      )
                    )}
                  </div>

                  <div className="flex flex-wrap gap-3 text-[11px] text-slate-600 pt-1">
                    <span className="text-emerald-700 font-medium">Green: Present</span>
                    <span>·</span>
                    <span className="text-red-700 font-medium">Red: Absent</span>
                    <span>·</span>
                    <span className="text-amber-700 font-medium">Amber: Holiday / Partial</span>
                    <span>·</span>
                    <span className="text-slate-500 font-medium">Grey: Non-Working Day</span>
                  </div>
                </div>

                <div className="lg:col-span-5 bg-white/80 backdrop-blur-[2px] border border-slate-200 rounded-xl p-5 space-y-4">
                  <h3 className="text-base font-bold text-slate-900">Subject-Wise Attendance</h3>
                  {data.subjectWise.length === 0 ? (
                    <p className="text-xs text-slate-500">
                      No completed subject sessions recorded yet. Daily roll-call sessions are included in your semester and overall attendance percentages.
                    </p>
                  ) : (
                    <div className="divide-y divide-slate-100">
                      {data.subjectWise.map((s) => (
                        <div key={s.subjectId} className="py-3 flex items-center justify-between gap-3">
                          <div>
                            <div className="text-xs font-semibold text-slate-900">
                              {s.subjectCode} · {s.subjectName}
                            </div>
                            <div className="text-xs text-slate-500 tabular-nums mt-0.5">
                              Attended {s.present} of {s.total} sessions
                            </div>
                          </div>
                          <div
                            className={`text-sm font-bold tabular-nums ${
                              s.hasData === false || s.total === 0
                                ? 'text-slate-500 text-xs font-medium'
                                : s.percentage >= 75
                                  ? 'text-emerald-700'
                                  : 'text-amber-700'
                            }`}
                          >
                            {s.hasData === false || s.total === 0
                              ? s.message || 'No attendance data available'
                              : `${s.percentage}%`}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}

            {tab === 'biometrics' && (
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                <div className="bg-white/80 backdrop-blur-[2px] border border-slate-200 rounded-xl p-5 space-y-4">
                  <h3 className="text-base font-bold text-slate-900">Face Biometric Enrollment & Privacy</h3>
                  <p className="text-xs text-slate-600 leading-relaxed">
                    Your camera extracts a unique 128-dimensional facial feature vector locally in your
                    browser, verifies uniqueness against other registered accounts, encrypts the stored
                    embedding on the server using AES-256-GCM, and compares live captures exclusively against
                    your authenticated profile before marking attendance. Raw photographs are never saved.
                  </p>
                  <div className="rounded-lg border border-slate-200 bg-slate-50 p-4 text-xs space-y-1.5">
                    <div>
                      <span className="text-slate-500">Face ID Status:</span>{' '}
                      <span className="font-semibold text-slate-900">
                        {data.biometricStatus.enrolled
                          ? 'Created & Active'
                          : data.biometricStatus.reEnrollRequired
                            ? 'Re-Creation Required (Security Upgrade)'
                            : 'Not Created Yet'}
                      </span>
                    </div>
                    {data.biometricStatus.enrolled && (
                      <>
                        <div>
                          <span className="text-slate-500">Your Face ID:</span>{' '}
                          <span className="font-mono-tabular font-bold text-emerald-700">
                            {data.biometricStatus.faceId || 'Active'}
                          </span>
                        </div>
                        <div>
                          <span className="text-slate-500">Samples Stored:</span>{' '}
                          <span className="font-mono-tabular font-semibold">
                            {data.biometricStatus.sampleCount}
                          </span>
                        </div>
                        <div>
                          <span className="text-slate-500">Retention Policy:</span>{' '}
                          <span className="font-mono-tabular">
                            {data.biometricStatus.retentionPolicyVersion}
                          </span>
                        </div>
                      </>
                    )}
                  </div>
                  <div className="flex flex-wrap gap-2.5">
                    <button
                      type="button"
                      onClick={() => setCameraModal({ mode: 'enroll' })}
                      className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-slate-900 rounded-lg hover:bg-slate-800"
                    >
                      <Camera className="h-4 w-4" />
                      {data.biometricStatus.enrolled
                        ? 'Re-Create Face ID'
                        : data.biometricStatus.reEnrollRequired
                          ? 'Re-Create Face ID (Security Upgrade)'
                          : 'Create Face ID'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setShowCalibrationModal(true)}
                      className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-blue-800 bg-blue-50 border border-blue-200 rounded-lg hover:bg-blue-100"
                    >
                      <SlidersHorizontal className="h-4 w-4" />
                      Face Calibration Helper (15s)
                    </button>
                    {data.biometricStatus.enrolled && (
                      <>
                        <button
                          type="button"
                          onClick={() => setCameraModal({ mode: 'test' })}
                          className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-blue-700 bg-blue-50 border border-blue-200 rounded-lg hover:bg-blue-100"
                        >
                          <ShieldCheck className="h-4 w-4" />
                          Check Face ID Match
                        </button>
                        <button
                          type="button"
                          onClick={handleDeleteBiometrics}
                          className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-red-700 border border-red-300 rounded-lg hover:bg-red-50"
                        >
                          <Trash2 className="h-4 w-4" />
                          Delete Face ID
                        </button>
                      </>
                    )}
                  </div>
                </div>

                <div className="bg-white/80 backdrop-blur-[2px] border border-slate-200 rounded-xl p-5 space-y-4">
                  <div className="flex items-center gap-2">
                    <KeyRound className="h-4 w-4 text-slate-700" />
                    <h3 className="text-base font-bold text-slate-900">Portal Password Security</h3>
                  </div>
                  <p className="text-xs text-slate-600">
                    Set or update your portal password for direct email sign-in alongside Google Sign-In.
                  </p>
                  <form onSubmit={handleUpdatePassword} className="space-y-3">
                    <input
                      type="password"
                      required
                      minLength={8}
                      value={newPassword}
                      onChange={(e) => setNewPassword(e.target.value)}
                      placeholder="New password (min 8 characters)"
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs"
                    />
                    {pwdMsg && <p className="text-xs text-emerald-700">{pwdMsg}</p>}
                    <button
                      type="submit"
                      className="px-4 py-2 text-xs font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800"
                    >
                      Save Portal Password
                    </button>
                  </form>
                </div>
              </div>
            )}
          </>
        ) : null}
      </main>

      {cameraModal && (
        <Suspense fallback={null}>
          <CameraVerificationModal
            mode={cameraModal.mode}
            faceId={data?.biometricStatus.faceId}
            sessionId={cameraModal.sessionId}
            sessionLabel={cameraModal.sessionLabel}
            locationRequired={data?.collegeSettings?.locationVerificationEnabled ?? true}
            livenessRequired={data?.collegeSettings?.livenessRequired ?? true}
            requireClassroomPin={data?.collegeSettings?.requireClassroomPin ?? false}
            campusLocation={
              data?.collegeSettings
                ? {
                    latitude: data.collegeSettings.collegeLatitude,
                    longitude: data.collegeSettings.collegeLongitude,
                    radiusMeters: data.collegeSettings.geofenceRadiusMeters,
                  }
                : null
            }
            onClose={() => setCameraModal(null)}
            onSuccess={(msg) => {
              const mode = cameraModal.mode;
              setCameraModal(null);
              setBannerMsg(msg);
              if (mode === 'verify') {
                pushNotificationToast({
                  type: 'attendance_updated',
                  title: 'Attendance Updated',
                  message: msg,
                });
              }
              broadcastDataChange(mode === 'verify' ? 'ATTENDANCE_MARKED' : 'DATA_UPDATED');
              loadDashboard();
            }}
            onRequestAssistedFallback={handleAssistedFallback}
          />
        </Suspense>
      )}

      {showCalibrationModal && (
        <Suspense fallback={null}>
          <FaceCalibrationModal
            proceedLabel={data?.biometricStatus.enrolled ? 'Proceed to Re-Create Face ID' : 'Proceed to Create Face ID'}
            onClose={() => setShowCalibrationModal(false)}
            onProceedToRegister={() => {
              setShowCalibrationModal(false);
              setCameraModal({ mode: 'enroll' });
            }}
          />
        </Suspense>
      )}
    </div>
  );
};
