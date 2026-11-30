import { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import { onAuthStateChanged, signOut } from 'firebase/auth';
import { doc, onSnapshot } from 'firebase/firestore';
import { auth, buildFirestoreErrorInfo, firestore, OperationType } from './lib/firebase';
import { ApiError, apiFetch, getAuthToken, setAuthToken, subscribeDataChange } from './lib/api';
import { AcademicYear, AuthMeResponse, CollegeSettings, Department, Semester } from './types';
import { ErrorBoundary } from './components/ErrorBoundary';
import { LoginView } from './components/LoginView';
import { NotificationToastHost } from './components/NotificationCenter';
import { pushNotificationToast } from './lib/notifications';
import { OFFICIAL_COLLEGE_LOGO_URL, resolveCollegeLogoUrl } from './lib/branding';
import {
  clearSecurityBlock,
  collectClientSecuritySignals,
  getActiveSecurityBlock,
  isBlockingSecurityCode,
  reportSecurityBlock,
  sampleGeolocationIfPermitted,
  type SecurityBlockInfo,
  subscribeSecurityBlock,
} from './lib/clientSecuritySignals';

const QrRegistrationView = lazy(() =>
  import('./components/QrRegistrationView').then((m) => ({ default: m.QrRegistrationView }))
);
const QrAttendanceCheckInView = lazy(() =>
  import('./components/QrAttendanceCheckInView').then((m) => ({
    default: m.QrAttendanceCheckInView,
  }))
);
const StudentPortal = lazy(() =>
  import('./components/StudentPortal').then((m) => ({ default: m.StudentPortal }))
);
const StaffPortal = lazy(() =>
  import('./components/StaffPortal').then((m) => ({ default: m.StaffPortal }))
);
const AdminPortal = lazy(() =>
  import('./components/AdminPortal').then((m) => ({ default: m.AdminPortal }))
);

const PortalLoader = ({ message = 'Loading portal...' }: { message?: string }) => (
  <div className="min-h-screen bg-transparent flex items-center justify-center p-6">
    <div className="bg-white/85 backdrop-blur-[2px] border border-slate-200 rounded-xl px-6 py-5 text-sm text-slate-700 shadow-xs flex items-center gap-4">
      <img
        src={OFFICIAL_COLLEGE_LOGO_URL}
        alt="Swarna Bharathi Institute of Science and Technology Official Logo"
        referrerPolicy="no-referrer"
        className="official-logo-hd h-14 w-14 rounded-xl object-contain border border-slate-200 bg-white p-1 shrink-0"
      />
      <span>{message}</span>
    </div>
  </div>
);

export default function App() {
  const [publicInfo, setPublicInfo] = useState<{
    settings: CollegeSettings | null;
    departments: Department[];
    academicYears: AcademicYear[];
    semesters: Semester[];
  }>({
    settings: null,
    departments: [],
    academicYears: [],
    semesters: [],
  });
  const [publicInfoLastUpdated, setPublicInfoLastUpdated] = useState<Date | null>(null);
  const [refreshingPublicInfo, setRefreshingPublicInfo] = useState(false);

  const [me, setMe] = useState<AuthMeResponse | null>(null);
  const [loadingMe, setLoadingMe] = useState(() => Boolean(getAuthToken()));
  const [authError, setAuthError] = useState<string | null>(null);
  const [portalBannerMsg, setPortalBannerMsg] = useState<string | null>(null);
  const loggingOutRef = useRef(false);

  const [securityBlock, setSecurityBlock] = useState<SecurityBlockInfo | null>(() =>
    getActiveSecurityBlock()
  );
  const [securityGateChecking, setSecurityGateChecking] = useState(true);
  const [recheckingSecurity, setRecheckingSecurity] = useState(false);

  const pathname = window.location.pathname.toLowerCase();
  const searchParams = new URLSearchParams(window.location.search);
  const initialQrToken = searchParams.get('registerQr') || '';
  const initialAttendQrToken = searchParams.get('attendQr') || '';
  const initialSetupToken = searchParams.get('setupToken') || '';

  const [showQrRegister, setShowQrRegister] = useState(
    Boolean(initialQrToken) || pathname === '/register' || pathname === '/qr-register'
  );
  const [showQrAttend, setShowQrAttend] = useState(
    Boolean(initialAttendQrToken) || pathname === '/attend' || pathname === '/check-in'
  );
  const [activeSetupToken, setActiveSetupToken] = useState(initialSetupToken);
  const showQrRegisterRef = useRef(showQrRegister);
  showQrRegisterRef.current = showQrRegister;
  const showQrAttendRef = useRef(showQrAttend);
  showQrAttendRef.current = showQrAttend;

  const loadPublicInfo = useCallback(async () => {
    setRefreshingPublicInfo(true);
    try {
      const res = await apiFetch<typeof publicInfo>('/api/college/public-info', {
        skipAuth: true,
        cache: 'no-store',
      });
      setPublicInfo(res);
      setPublicInfoLastUpdated(new Date());
    } catch {
      // Ignore transient network errors
    } finally {
      setRefreshingPublicInfo(false);
    }
  }, []);

  useEffect(() => {
    void loadPublicInfo();
    const unsubBroadcast = subscribeDataChange((type) => {
      if (type === 'SETTINGS_UPDATED' || type === 'DATA_UPDATED') {
        void loadPublicInfo();
      }
    });

    let isFirst = true;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    let lastCatalogRefreshAt = 0;
    const mountedAt = Date.now();
    const unsubCatalog = onSnapshot(
      doc(firestore, 'systemCatalog', 'college'),
      (snap) => {
        if (isFirst) {
          isFirst = false;
          return;
        }
        if (snap.metadata.hasPendingWrites || Date.now() - mountedAt < 2500) {
          return;
        }
        if (snap.exists()) {
          const elapsed = Date.now() - lastCatalogRefreshAt;
          const delay = elapsed >= 15000 ? 1200 : Math.max(1200, 15000 - elapsed);
          if (debounceTimer) clearTimeout(debounceTimer);
          debounceTimer = setTimeout(() => {
            debounceTimer = null;
            lastCatalogRefreshAt = Date.now();
            void loadPublicInfo();
          }, delay);
        }
      },
      (err) => {
        console.warn(
          'Firestore listener warning:',
          JSON.stringify(buildFirestoreErrorInfo(err, OperationType.GET, 'systemCatalog/college'))
        );
      }
    );

    return () => {
      unsubBroadcast();
      unsubCatalog();
      if (debounceTimer) clearTimeout(debounceTimer);
    };
  }, [loadPublicInfo]);

  const fetchMe = useCallback(async () => {
    if (!getAuthToken()) {
      setMe(null);
      setLoadingMe(false);
      return;
    }
    setLoadingMe(true);
    setAuthError(null);
    try {
      const res = await apiFetch<AuthMeResponse>('/api/auth/me', { cache: 'no-store' });
      setMe(res);
    } catch (err) {
      if (err instanceof ApiError && isBlockingSecurityCode(err.code)) {
        setMe(null);
        return;
      }
      setAuthToken(null);
      setMe(null);
      setAuthError(err instanceof Error ? err.message : 'Session validation failed.');
      if (
        !showQrRegisterRef.current &&
        !showQrAttendRef.current &&
        auth.currentUser &&
        err instanceof ApiError &&
        (err.status === 401 || err.status === 403)
      ) {
        void signOut(auth).catch(() => {});
      }
    } finally {
      setLoadingMe(false);
    }
  }, []);

  const runWebsiteSecurityCheck = useCallback(async (isManualRecheck = false) => {
    if (isManualRecheck) {
      setRecheckingSecurity(true);
    }
    try {
      const [signals, geoSamples] = await Promise.all([
        collectClientSecuritySignals(true),
        sampleGeolocationIfPermitted(2000),
      ]);

      if (signals.networkType && signals.networkType.trim().toLowerCase() === 'vpn') {
        reportSecurityBlock({
          code: 'VPN_OR_PROXY_DETECTED',
          message:
            'Active VPN connection detected on your phone. Disconnect your VPN in device settings to enter the SBIT website.',
          detectedAt: Date.now(),
        });
        return false;
      }

      if (signals.geolocationTampered) {
        reportSecurityBlock({
          code: 'LOCATION_SPOOF_DETECTED',
          message:
            'Location-changing app or tampered geolocation API detected. Disable Fake GPS / location spoofing tools to enter the SBIT website.',
          detectedAt: Date.now(),
        });
        return false;
      }

      await apiFetch<{ allowed: boolean }>('/api/security/verify-access', {
        method: 'POST',
        skipAuth: true,
        body: JSON.stringify({
          clientSecuritySignals: signals,
          ...(geoSamples.length > 0 ? { geolocationSamples: geoSamples } : {}),
        }),
      });

      clearSecurityBlock();
      if (isManualRecheck && getAuthToken()) {
        void fetchMe();
      }
      return true;
    } catch (err) {
      if (err instanceof ApiError && isBlockingSecurityCode(err.code)) {
        return false;
      }
      // If server returned a non-security error (or transient offline), keep local checks intact
      return !getActiveSecurityBlock();
    } finally {
      setSecurityGateChecking(false);
      if (isManualRecheck) {
        setRecheckingSecurity(false);
      }
    }
  }, [fetchMe]);

  useEffect(() => {
    const unsubBlock = subscribeSecurityBlock((nextBlock) => {
      setSecurityBlock(nextBlock);
      if (nextBlock) {
        setMe(null);
      }
    });

    void runWebsiteSecurityCheck(false);

    const onFocusOrOnline = () => {
      void runWebsiteSecurityCheck(false);
    };
    window.addEventListener('focus', onFocusOrOnline);
    window.addEventListener('online', onFocusOrOnline);

    const conn = (navigator as unknown as {
      connection?: { addEventListener?: (t: string, cb: () => void) => void; removeEventListener?: (t: string, cb: () => void) => void };
    }).connection;
    conn?.addEventListener?.('change', onFocusOrOnline);

    const periodicTimer = window.setInterval(() => {
      void runWebsiteSecurityCheck(false);
    }, 25000);

    return () => {
      unsubBlock();
      window.removeEventListener('focus', onFocusOrOnline);
      window.removeEventListener('online', onFocusOrOnline);
      conn?.removeEventListener?.('change', onFocusOrOnline);
      window.clearInterval(periodicTimer);
    };
  }, [runWebsiteSecurityCheck]);

  useEffect(() => {
    if (getAuthToken()) {
      void fetchMe();
    }
    const unsubscribe = onAuthStateChanged(auth, async (firebaseUser) => {
      if (loggingOutRef.current || showQrAttendRef.current) return;
      if (firebaseUser && !getAuthToken()) {
        try {
          const idToken = await firebaseUser.getIdToken();
          if (!idToken || getAuthToken() || loggingOutRef.current || showQrAttendRef.current) {
            return;
          }
          if (showQrRegisterRef.current) {
            // Registered users clicking a link with an active Google session enter directly; unregistered stay on QR registration
            try {
              const res = await apiFetch<AuthMeResponse>('/api/auth/me', {
                skipAuth: true,
                cache: 'no-store',
                headers: { Authorization: `Bearer ${idToken}` },
              });
              if (!loggingOutRef.current && res?.profile) {
                setAuthToken(idToken);
                setMe(res);
                setAuthError(null);
                setShowQrRegister(false);
                window.history.replaceState({}, '', '/');
              }
            } catch {
              // Unregistered / pending / removed user remains cleanly on QrRegistrationView
            }
            return;
          }
          setAuthToken(idToken);
          await fetchMe();
        } catch {
          // Ignore silent Firebase token refresh errors
        }
      }
    });
    return () => unsubscribe();
  }, [fetchMe]);

  const handleLogout = useCallback(async () => {
    loggingOutRef.current = true;
    try {
      await signOut(auth);
    } catch {
      // Ignore if not signed in via Firebase
    } finally {
      setAuthToken(null);
      setMe(null);
      setAuthError(null);
      setPortalBannerMsg(null);
      setShowQrRegister(false);
      setShowQrAttend(false);
      loggingOutRef.current = false;
    }
  }, []);

  const officialLogoUrl = resolveCollegeLogoUrl(
    me?.collegeSettings?.logoUrl || publicInfo.settings?.logoUrl
  );

  let view: React.ReactNode;

  if (securityBlock) {
    view = (
      <div className="min-h-screen bg-transparent flex items-center justify-center p-4">
        <div className="w-full max-w-lg rounded-2xl border-2 border-red-300 bg-white/95 backdrop-blur-xs p-6 sm:p-8 shadow-xl space-y-5 text-center">
          <div className="flex flex-col items-center gap-3">
            <img
              src={officialLogoUrl}
              alt="Swarna Bharathi Institute of Science and Technology Official Logo"
              referrerPolicy="no-referrer"
              className="official-logo-hd h-20 w-20 rounded-xl object-contain border border-slate-200 bg-white p-1 shadow-xs"
            />
            <span className="inline-flex items-center gap-1.5 rounded-full bg-red-100 px-3 py-1 text-xs font-bold uppercase tracking-wide text-red-800">
              {securityBlock.code === 'VPN_OR_PROXY_DETECTED'
                ? 'VPN / Proxy Connection Blocked'
                : 'Location Spoofing / Mock GPS Blocked'}
            </span>
            <h1 className="text-xl font-bold text-slate-900">
              Website Access Blocked
            </h1>
          </div>

          <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3.5 text-sm font-medium text-red-900 text-left leading-relaxed">
            {securityBlock.message}
          </div>

          <div className="rounded-xl border border-slate-200 bg-slate-50 px-4 py-3.5 text-xs text-slate-700 text-left space-y-1.5">
            <p className="font-semibold text-slate-900">How to unlock access:</p>
            <ul className="list-disc pl-4 space-y-1">
              <li>Turn OFF any VPN app on your phone (NordVPN, Turbo VPN, SuperVPN, Cloudflare WARP, Tailscale, Private Relay, etc.).</li>
              <li>Uninstall or turn OFF Fake GPS / Mock Location apps and disable Mock Location in Android Developer Options.</li>
              <li>Disable browser location-spoofing extensions and use your direct mobile data or campus Wi-Fi.</li>
            </ul>
          </div>

          <button
            type="button"
            disabled={recheckingSecurity}
            onClick={() => void runWebsiteSecurityCheck(true)}
            className="w-full py-3 px-5 rounded-xl bg-slate-900 text-white text-sm font-semibold hover:bg-slate-800 disabled:opacity-60 transition-colors"
          >
            {recheckingSecurity ? 'Checking Network & Device Integrity...' : 'Re-Check Network & Enter Website'}
          </button>
        </div>
      </div>
    );
  } else if (securityGateChecking) {
    view = <PortalLoader message="Verifying secure network & device integrity..." />;
  } else if (showQrRegister && !me) {
    view = (
      <Suspense fallback={<PortalLoader message="Loading Student Registration Portal..." />}>
        <QrRegistrationView
          initialToken={initialQrToken}
          collegeSettings={publicInfo.settings}
          departments={publicInfo.departments}
          academicYears={publicInfo.academicYears}
          semesters={publicInfo.semesters}
          onRefreshPublicInfo={loadPublicInfo}
          publicInfoLastUpdated={publicInfoLastUpdated}
          refreshingPublicInfo={refreshingPublicInfo}
          onProceedToSetup={(tok) => {
            setActiveSetupToken(tok);
            setShowQrRegister(false);
            window.history.replaceState({}, '', '/');
          }}
          onGoogleAuthenticated={() => {
            setShowQrRegister(false);
            window.history.replaceState({}, '', '/');
            void fetchMe();
          }}
          onBackToLogin={() => {
            setAuthError(null);
            setShowQrRegister(false);
            window.history.replaceState({}, '', '/');
          }}
        />
      </Suspense>
    );
  } else if (showQrAttend && !me) {
    view = (
      <Suspense fallback={<PortalLoader message="Loading Attendance Check-In..." />}>
        <QrAttendanceCheckInView
          initialToken={initialAttendQrToken}
          collegeSettings={publicInfo.settings}
          onRefreshPublicInfo={loadPublicInfo}
          publicInfoLastUpdated={publicInfoLastUpdated}
          refreshingPublicInfo={refreshingPublicInfo}
          onAuthenticated={(msg) => {
            if (msg) {
              setPortalBannerMsg(msg);
              if (msg.toLowerCase().includes('attendance marked') || msg.toLowerCase().includes('matched')) {
                pushNotificationToast({
                  type: 'attendance_updated',
                  title: 'Attendance Updated',
                  message: msg,
                });
              }
            }
            setShowQrAttend(false);
            void fetchMe();
          }}
          onBackToLogin={() => {
            setShowQrAttend(false);
            window.history.replaceState({}, '', '/');
          }}
        />
      </Suspense>
    );
  } else if (loadingMe) {
    view = <PortalLoader message="Verifying institutional account and loading portal..." />;
  } else if (!me) {
    view = (
      <div>
        {authError && (
          <div className="bg-red-50 border-b border-red-200 px-4 py-2.5 text-center text-xs font-medium text-red-800">
            {authError}
          </div>
        )}
        <LoginView
          collegeSettings={publicInfo.settings}
          initialSetupToken={activeSetupToken}
          lastUpdatedAt={publicInfoLastUpdated}
          isRefreshingSite={refreshingPublicInfo}
          onRefreshSite={loadPublicInfo}
          onAuthenticated={fetchMe}
          onClearAuthError={() => setAuthError(null)}
          onOpenQrRegistration={() => {
            setAuthError(null);
            setShowQrRegister(true);
          }}
          onOpenQrAttendance={() => {
            setAuthError(null);
            setShowQrAttend(true);
          }}
        />
      </div>
    );
  } else if (me.profile.role === 'super_admin') {
    view = (
      <Suspense fallback={<PortalLoader message="Loading Super Admin Portal..." />}>
        <AdminPortal me={me} onLogout={handleLogout} />
      </Suspense>
    );
  } else if (me.profile.role === 'staff') {
    view = (
      <Suspense fallback={<PortalLoader message="Loading Staff Portal..." />}>
        <StaffPortal
          me={me}
          departments={publicInfo.departments}
          semesters={publicInfo.semesters}
          onLogout={handleLogout}
        />
      </Suspense>
    );
  } else {
    view = (
      <Suspense fallback={<PortalLoader message="Loading Student Portal..." />}>
        <StudentPortal me={me} initialBannerMsg={portalBannerMsg} onLogout={handleLogout} />
      </Suspense>
    );
  }

  return (
    <ErrorBoundary>
      {/* Clean, fast official institutional background emblem */}
      <div
        aria-hidden="true"
        className="fixed inset-0 z-0 pointer-events-none bg-slate-50 flex items-center justify-center overflow-hidden"
      >
        <img
          src={officialLogoUrl}
          alt=""
          referrerPolicy="no-referrer"
          className="official-logo-hd w-[min(84vw,720px)] max-h-[84vh] object-contain opacity-[0.20] mix-blend-multiply select-none"
        />
      </div>
      <NotificationToastHost />
      <div className="relative z-10 min-h-screen">{view}</div>
    </ErrorBoundary>
  );
}
