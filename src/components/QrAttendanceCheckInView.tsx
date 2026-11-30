import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  CalendarOff,
  Camera,
  CheckCircle2,
  Clock,
  QrCode,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import { apiFetch, ApiError, broadcastDataChange, setAuthToken } from '../lib/api';
import { auth } from '../lib/firebase';
import type { FrameAnalysisResult } from '../lib/faceEngine';
import { CollegeSettings } from '../types';
import { RefreshBar } from './RefreshBar';
import { FaceLivenessHeatmapOverlay } from './FaceLivenessHeatmapOverlay';
import { resolveCollegeLogoUrl } from '../lib/branding';
import {
  type ClientSecuritySignals,
  collectClientSecuritySignals,
  detectGeolocationTampering,
  isBlockingSecurityCode,
  reportSecurityBlock,
} from '../lib/clientSecuritySignals';

function calcDistanceMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371000;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(R * c);
}

interface QrAttendanceCheckInViewProps {
  initialToken: string;
  collegeSettings: CollegeSettings | null;
  onRefreshPublicInfo?: () => void | Promise<void>;
  publicInfoLastUpdated?: Date | null;
  refreshingPublicInfo?: boolean;
  onAuthenticated: (bannerMsg?: string) => void;
  onBackToLogin: () => void;
}

interface LookupSlotInfo {
  slot: 'morning' | 'afternoon';
  startTime12h: string;
  endTime12h: string;
  status: 'scheduled' | 'active' | 'closed' | 'cancelled';
  alreadyMarked: boolean;
  message: string;
}

interface LookupResponse {
  student: {
    fullName: string;
    rollNumber: string;
    departmentCode: string | null;
    className: string | null;
    hasBiometrics: boolean;
    reEnrollRequired?: boolean;
    faceId?: string | null;
  };
  todaySchedule?: {
    dayEval: {
      dateIST: string;
      dayStatus: string;
      isWorkingDay: boolean;
      isHoliday: boolean;
      holidayTitle: string | null;
      holidayReason: string | null;
      overrideTitle: string | null;
      overrideReason: string | null;
    };
    morning: LookupSlotInfo;
    afternoon: LookupSlotInfo;
  };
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
  collegeSettings: {
    locationVerificationEnabled: boolean;
    livenessRequired: boolean;
    requireClassroomPin?: boolean;
    strictCampusNetworkMode?: string;
  };
}

export const QrAttendanceCheckInView: React.FC<QrAttendanceCheckInViewProps> = ({
  initialToken,
  collegeSettings,
  onRefreshPublicInfo,
  publicInfoLastUpdated = null,
  refreshingPublicInfo = false,
  onAuthenticated,
  onBackToLogin,
}) => {
  const [qrToken, setQrToken] = useState(initialToken || 'SBIT-ATTEND-CAMPUS');
  const [qrInfo, setQrInfo] = useState<{
    label: string;
    departmentId: string | null;
    sessionId: string | null;
  } | null>(null);
  const [boundSession, setBoundSession] = useState<{
    id: string;
    sessionCode: string;
    subjectCode: string;
    subjectName: string;
    className: string;
    sessionDate: string;
    startTime: string;
    endTime: string;
    status: string;
  } | null>(null);
  const [qrError, setQrError] = useState<string | null>(null);
  const [checkingQr, setCheckingQr] = useState(false);

  const [rollNumber, setRollNumber] = useState('');
  const [lookingUp, setLookingUp] = useState(false);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [lookupData, setLookupData] = useState<LookupResponse | null>(null);
  const [selectedSessionId, setSelectedSessionId] = useState<string>('');

  // Camera & liveness states
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const timerRef = useRef<number | null>(null);
  const earHistoryRef = useRef<number[]>([]);
  const blinkAtRef = useRef<number | null>(null);
  const lastBoxCenterRef = useRef<{ x: number; y: number } | null>(null);
  const missedFaceStreakRef = useRef(0);
  const spoofStreakRef = useRef(0);

  const [modelsReady, setModelsReady] = useState(false);
  const [cameraReady, setCameraReady] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [analysis, setAnalysis] = useState<FrameAnalysisResult | null>(null);
  const [blinkDetected, setBlinkDetected] = useState(false);
  const [coords, setCoords] = useState<{ latitude: number; longitude: number } | null>(null);
  const geoSamplesRef = useRef<
    Array<{
      latitude: number;
      longitude: number;
      accuracy: number | null;
      altitude: number | null;
      altitudeAccuracy: number | null;
      speed: number | null;
      heading: number | null;
      timestamp: number;
    }>
  >([]);
  const [classroomPin, setClassroomPin] = useState('');
  const [locationStatus, setLocationStatus] = useState('Checking campus location...');
  const [locationError, setLocationError] = useState<string | null>(null);
  const [securityBlock, setSecurityBlock] = useState<{ code: string; message: string } | null>(null);
  const clientSignalsRef = useRef<ClientSecuritySignals | null>(null);

  const [lastUpdatedAt, setLastUpdatedAt] = useState<Date | null>(publicInfoLastUpdated);
  const [verifying, setVerifying] = useState(false);
  const [verifyError, setVerifyError] = useState<string | null>(null);
  const faceEngineRef = useRef<typeof import('../lib/faceEngine') | null>(null);

  const [checkingLiveMatch, setCheckingLiveMatch] = useState(false);
  const [liveFaceMatch, setLiveFaceMatch] = useState<{
    matched: boolean;
    faceId: string;
    distance?: number;
    threshold?: number;
    cosineSimilarity?: number;
    geometryChecked?: boolean;
    geometryMatched?: boolean;
    geometryDistance?: number | null;
    separationMargin?: number | null;
    stagesPassed?: string[];
    message: string;
  } | null>(null);
  const liveMatchBlinkLockRef = useRef(false);
  const liveMatchSeqRef = useRef(0);
  const lastLiveMatchAtRef = useRef(0);
  const AUTO_CAPTURE_WINDOW_SECONDS = 20;
  const [autoCaptureEnabled, setAutoCaptureEnabled] = useState(true);
  const [autoCaptureSecondsLeft, setAutoCaptureSecondsLeft] = useState(AUTO_CAPTURE_WINDOW_SECONDS);
  const [autoCaptureTimedOut, setAutoCaptureTimedOut] = useState(false);
  const autoVerifyLockRef = useRef(false);
  const prevBlinkDetectedRef = useRef(false);

  const checkAttendanceQr = useCallback(async () => {
    if (!qrToken.trim()) return;
    setCheckingQr(true);
    setQrError(null);
    try {
      const res = await apiFetch<{
        qr: { label: string; departmentId: string | null; sessionId: string | null };
        boundSession: typeof boundSession;
      }>(`/api/qr/attendance/${encodeURIComponent(qrToken.trim())}`, {
        skipAuth: true,
        cache: 'no-store',
      });
      setQrInfo(res.qr);
      setBoundSession(res.boundSession);
      setLastUpdatedAt(new Date());
    } catch (err) {
      setQrInfo(null);
      setBoundSession(null);
      setQrError(err instanceof Error ? err.message : 'Invalid attendance QR code.');
    } finally {
      setCheckingQr(false);
    }
  }, [qrToken]);

  useEffect(() => {
    void checkAttendanceQr();
  }, [checkAttendanceQr]);

  const cameraActive = Boolean(lookupData?.student.hasBiometrics);
  const locationRequired =
    Boolean(selectedSessionId) &&
    (lookupData?.collegeSettings.locationVerificationEnabled ??
      collegeSettings?.locationVerificationEnabled ??
      true);
  const livenessRequired =
    lookupData?.collegeSettings.livenessRequired ?? collegeSettings?.livenessRequired ?? true;

  const requireClassroomPin =
    Boolean(selectedSessionId) &&
    (lookupData?.collegeSettings.requireClassroomPin ?? collegeSettings?.requireClassroomPin ?? false);

  const [checkingGps, setCheckingGps] = useState(false);

  const pushGeoSample = useCallback((pos: GeolocationPosition) => {
    const sample = {
      latitude: pos.coords.latitude,
      longitude: pos.coords.longitude,
      accuracy: Number.isFinite(pos.coords.accuracy) ? pos.coords.accuracy : null,
      altitude: typeof pos.coords.altitude === 'number' && Number.isFinite(pos.coords.altitude) ? pos.coords.altitude : null,
      altitudeAccuracy:
        typeof pos.coords.altitudeAccuracy === 'number' && Number.isFinite(pos.coords.altitudeAccuracy)
          ? pos.coords.altitudeAccuracy
          : null,
      speed: typeof pos.coords.speed === 'number' && Number.isFinite(pos.coords.speed) ? pos.coords.speed : null,
      heading: typeof pos.coords.heading === 'number' && Number.isFinite(pos.coords.heading) ? pos.coords.heading : null,
      timestamp: typeof pos.timestamp === 'number' && Number.isFinite(pos.timestamp) ? pos.timestamp : Date.now(),
    };
    geoSamplesRef.current = [...geoSamplesRef.current.slice(-4), sample];
  }, []);

  const runQrPreflightSecurityCheck = useCallback(
    async (lat: number | null, lng: number | null) => {
      if (!cameraActive) return;
      try {
        const signals = await collectClientSecuritySignals(true);
        clientSignalsRef.current = signals;
        const preflight = await apiFetch<{
          allowed: boolean;
          code: string | null;
          error: string | null;
        }>('/api/qr/attendance/location-security-check', {
          method: 'POST',
          skipAuth: true,
          body: JSON.stringify({
            rollNumber: lookupData?.student.rollNumber,
            latitude: lat,
            longitude: lng,
            geolocationSamples: geoSamplesRef.current,
            clientSecuritySignals: signals,
          }),
        });

        if (
          !preflight.allowed &&
          (preflight.code === 'VPN_OR_PROXY_DETECTED' ||
            preflight.code === 'LOCATION_SPOOF_DETECTED' ||
            preflight.code === 'IP_GEOLOCATION_MISMATCH' ||
            preflight.code === 'CAMPUS_NETWORK_REQUIRED')
        ) {
          const msg =
            preflight.error ||
            'VPN or location-changing app detected. Disable it to mark attendance.';
          autoVerifyLockRef.current = true;
          setSecurityBlock({ code: preflight.code, message: msg });
          setVerifyError(msg);
          if (isBlockingSecurityCode(preflight.code)) {
            reportSecurityBlock({
              code: preflight.code,
              message: msg,
              detectedAt: Date.now(),
            });
          }
          return;
        }
        setSecurityBlock(null);
      } catch {
        // Defer transient check failures to authoritative verify-and-mark endpoint
      }
    },
    [cameraActive, lookupData?.student.rollNumber]
  );

  const requestGps = useCallback(() => {
    if (!cameraActive) {
      setLocationError(null);
      setSecurityBlock(null);
      return;
    }
    if (!locationRequired) {
      setLocationError(null);
      setLocationStatus(
        selectedSessionId ? 'Campus location check optional' : 'No active session selected'
      );
      void runQrPreflightSecurityCheck(null, null);
      return;
    }
    if (!navigator.geolocation) {
      setLocationError('Geolocation is not supported by this browser.');
      return;
    }
    autoVerifyLockRef.current = false;
    setCheckingGps(true);
    setLocationError(null);
    setLocationStatus('Requesting live campus GPS & network security check...');

    const onSuccess = (pos: GeolocationPosition) => {
      pushGeoSample(pos);
      setCoords({ latitude: pos.coords.latitude, longitude: pos.coords.longitude });
      const acc = Math.round(pos.coords.accuracy || 0);
      setLocationStatus(
        `GPS captured (${pos.coords.latitude.toFixed(4)}, ${pos.coords.longitude.toFixed(4)}${acc > 0 ? `, ±${acc}m` : ''})`
      );
      setLocationError(null);
      setCheckingGps(false);
      void runQrPreflightSecurityCheck(pos.coords.latitude, pos.coords.longitude);
    };

    const onFinalError = (err: GeolocationPositionError) => {
      setCheckingGps(false);
      setLocationError(`Location permission unavailable (${err.message}).`);
      void runQrPreflightSecurityCheck(null, null);
    };

    navigator.geolocation.getCurrentPosition(
      onSuccess,
      (err) => {
        if (err.code === err.PERMISSION_DENIED) {
          onFinalError(err);
          return;
        }
        navigator.geolocation.getCurrentPosition(onSuccess, onFinalError, {
          enableHighAccuracy: false,
          timeout: 8000,
          maximumAge: 0,
        });
      },
      { enableHighAccuracy: true, timeout: 7000, maximumAge: 0 }
    );
  }, [cameraActive, locationRequired, selectedSessionId, pushGeoSample, runQrPreflightSecurityCheck]);

  useEffect(() => {
    requestGps();
  }, [requestGps]);

  const distanceFromCampus =
    coords && collegeSettings
      ? calcDistanceMeters(
          coords.latitude,
          coords.longitude,
          collegeSettings.collegeLatitude,
          collegeSettings.collegeLongitude
        )
      : null;
  const isOutsideCampus =
    locationRequired &&
    distanceFromCampus !== null &&
    collegeSettings !== null &&
    distanceFromCampus > collegeSettings.geofenceRadiusMeters;

  // Start camera & face models when biometrics are confirmed enrolled
  useEffect(() => {
    if (!cameraActive) return;
    let cancelled = false;

    async function initCamera() {
      try {
        const engine = faceEngineRef.current || (await import('../lib/faceEngine'));
        faceEngineRef.current = engine;
        await engine.ensureFaceModelsLoaded();
        if (cancelled) return;
        setModelsReady(true);

        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } },
          audio: false,
        });
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        streamRef.current = stream;
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play();
          setCameraReady(true);
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Unable to start camera';
        setCameraError(`Camera initialization failed: ${msg}. Please allow camera permission.`);
      }
    }

    initCamera();

    return () => {
      cancelled = true;
      faceEngineRef.current?.resetFaceLivenessStream();
      if (timerRef.current) window.clearInterval(timerRef.current);
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
      }
      setCameraReady(false);
    };
  }, [cameraActive]);

  // Continuous tight non-overlapping frame analysis loop (~12-20 fps so natural blinks are caught on the first blink)
  useEffect(() => {
    if (!cameraActive || !cameraReady || !modelsReady || verifying) return;
    let cancelled = false;

    const tick = async () => {
      if (cancelled) return;
      if (videoRef.current && videoRef.current.readyState >= 2 && faceEngineRef.current) {
        try {
          const res = await faceEngineRef.current.analyzeVideoFrame(videoRef.current, false);
          if (cancelled) return;
          setAnalysis(res);

          const now = Date.now();
          let jumped = false;
          if (res.faceCount === 1 && res.boxCenter && lastBoxCenterRef.current) {
            const jumpDist = Math.hypot(
              res.boxCenter.x - lastBoxCenterRef.current.x,
              res.boxCenter.y - lastBoxCenterRef.current.y
            );
            if (jumpDist > 0.38) jumped = true;
          }

          if (res.faceCount === 1) {
            lastBoxCenterRef.current = res.boxCenter;
            missedFaceStreakRef.current = 0;
            if (res.livenessHeatmap?.spoofStatus === 'screen_glare_or_moire_risk') {
              spoofStreakRef.current += 1;
            } else {
              spoofStreakRef.current = 0;
            }
          } else if (res.faceCount === 0) {
            missedFaceStreakRef.current += 1;
            spoofStreakRef.current = 0;
            if (missedFaceStreakRef.current >= 8) {
              lastBoxCenterRef.current = null;
            }
          } else {
            missedFaceStreakRef.current = 8;
            spoofStreakRef.current = 0;
            lastBoxCenterRef.current = null;
          }

          const shouldResetLiveness =
            res.faceCount > 1 ||
            (res.faceCount === 0 && missedFaceStreakRef.current >= 8) ||
            jumped ||
            spoofStreakRef.current >= 4;

          if (shouldResetLiveness) {
            earHistoryRef.current = [];
            blinkAtRef.current = null;
            setBlinkDetected(false);
            liveMatchBlinkLockRef.current = false;
            liveMatchSeqRef.current += 1;
            setCheckingLiveMatch(false);
            setLiveFaceMatch(null);
          } else if (res.faceCount === 1) {
            if (blinkAtRef.current !== null && now - blinkAtRef.current > 20000) {
              blinkAtRef.current = null;
              earHistoryRef.current = [];
              setBlinkDetected(false);
              liveMatchBlinkLockRef.current = false;
              liveMatchSeqRef.current += 1;
              setCheckingLiveMatch(false);
              setLiveFaceMatch(null);
            }
            if (res.ear !== null) {
              const blinkEval = faceEngineRef.current.evaluateBlinkInHistory(
                earHistoryRef.current,
                res.ear
              );
              earHistoryRef.current = blinkEval.history;
              if (blinkEval.blinkDetected) {
                blinkAtRef.current = now;
                setBlinkDetected(true);
              }
            }
          }
        } catch {
          // Ignore transient frame read issues
        }
      }
      if (!cancelled) {
        timerRef.current = window.setTimeout(() => {
          void tick();
        }, 28);
      }
    };

    timerRef.current = window.setTimeout(() => {
      void tick();
    }, 20);

    return () => {
      cancelled = true;
      if (timerRef.current) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [cameraActive, cameraReady, modelsReady, verifying]);

  useEffect(() => {
    if (blinkDetected && !prevBlinkDetectedRef.current) {
      autoVerifyLockRef.current = false;
    }
    prevBlinkDetectedRef.current = blinkDetected;
  }, [blinkDetected]);

  const verifyPrereqsMet =
    !securityBlock &&
    (!locationRequired || Boolean(coords)) &&
    (!requireClassroomPin || /^\d{6}$/.test(classroomPin.trim()));

  // 15-second guided Auto-Capture countdown window
  useEffect(() => {
    if (
      !autoCaptureEnabled ||
      !lookupData ||
      !cameraActive ||
      !cameraReady ||
      !modelsReady ||
      verifying ||
      !verifyPrereqsMet
    ) {
      return;
    }

    const timer = window.setInterval(() => {
      setAutoCaptureSecondsLeft((prev) => {
        if (prev <= 1) {
          setAutoCaptureTimedOut(true);
          setAutoCaptureEnabled(false);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [
    autoCaptureEnabled,
    lookupData,
    cameraActive,
    cameraReady,
    modelsReady,
    verifying,
    verifyPrereqsMet,
  ]);

  useEffect(() => {
    if (!cameraActive || !cameraReady || !modelsReady || verifying || !lookupData) return;
    if (livenessRequired && !blinkDetected) return;
    if (autoCaptureEnabled && verifyPrereqsMet && !autoVerifyLockRef.current) {
      // Auto-verify will immediately capture & mark attendance without a redundant check-face-match call
      return;
    }
    if (
      !analysis ||
      analysis.faceCount !== 1 ||
      !analysis.lightingOk ||
      !analysis.centeringOk ||
      !analysis.sizeOk ||
      !analysis.poseOk
    ) {
      return;
    }
    if (liveMatchBlinkLockRef.current) return;
    const now = Date.now();
    if (now - lastLiveMatchAtRef.current < 1200) return;

    liveMatchBlinkLockRef.current = true;
    lastLiveMatchAtRef.current = now;
    const seq = ++liveMatchSeqRef.current;
    const activeRoll = lookupData.student.rollNumber;
    const activeQr = qrToken.trim();

    void (async () => {
      setCheckingLiveMatch(true);
      try {
        const engine = faceEngineRef.current || (await import('../lib/faceEngine'));
        faceEngineRef.current = engine;
        const captured: FrameAnalysisResult[] = [];
        for (let i = 0; i < 3; i++) {
          if (seq !== liveMatchSeqRef.current || !videoRef.current) return;
          if (i > 0) await new Promise((r) => setTimeout(r, 90));
          if (seq !== liveMatchSeqRef.current || !videoRef.current) return;
          const frame = await engine.analyzeVideoFrame(videoRef.current, true);
          if (
            frame.faceCount !== 1 ||
            !engine.isValidFeatureVector(frame.descriptor) ||
            !frame.lightingOk ||
            !frame.centeringOk ||
            !frame.sizeOk ||
            !frame.poseOk
          ) {
            liveMatchBlinkLockRef.current = false;
            return;
          }
          captured.push(frame);
        }

        const d1 = captured[0].descriptor!;
        const d2 = captured[1].descriptor!;
        const d3 = captured[2].descriptor!;
        const pair12 = engine.computeNormalizedFaceDistance(d1, d2);
        const pair23 = engine.computeNormalizedFaceDistance(d2, d3);
        const pair13 = engine.computeNormalizedFaceDistance(d1, d3);
        if (pair12 > 0.22 || pair23 > 0.22 || pair13 > 0.22) {
          liveMatchBlinkLockRef.current = false;
          return;
        }

        const frameVariance = Math.max(pair12, pair23, pair13);

        const liveGeometries = captured
          .map((f) => f.landmarkGeometry)
          .filter((g): g is number[] => Array.isArray(g) && g.length === 12);

        const resp = await apiFetch<{
          faceId: string;
          matched: boolean;
          distance: number;
          threshold: number;
          cosineSimilarity?: number;
          geometryChecked?: boolean;
          geometryMatched?: boolean;
          geometryDistance?: number | null;
          separationMargin?: number | null;
          stagesPassed?: string[];
          message: string;
        }>('/api/qr/attendance/check-face-match', {
          method: 'POST',
          skipAuth: true,
          body: JSON.stringify({
            qrToken: activeQr,
            rollNumber: activeRoll,
            descriptors: [d1, d2, d3],
            ...(liveGeometries.length > 0 ? { landmarkGeometries: liveGeometries } : {}),
            livenessPassed: livenessRequired ? blinkDetected && frameVariance > 0.0002 : true,
            livenessSignals: {
              blinkDetected,
              headTurnDetected: true,
              frameVariance,
            },
          }),
        });

        if (seq !== liveMatchSeqRef.current) return;
        setLiveFaceMatch(resp);
      } catch (err) {
        if (seq !== liveMatchSeqRef.current) return;
        if (err instanceof ApiError && err.code === 'LIVENESS_FAILED') {
          liveMatchBlinkLockRef.current = false;
        }
      } finally {
        if (seq === liveMatchSeqRef.current) {
          setCheckingLiveMatch(false);
        }
      }
    })();
  }, [
    cameraActive,
    cameraReady,
    modelsReady,
    verifying,
    lookupData,
    qrToken,
    livenessRequired,
    blinkDetected,
    analysis,
    autoCaptureEnabled,
    verifyPrereqsMet,
  ]);

  async function handleLookup(e: React.FormEvent) {
    e.preventDefault();
    setLookupError(null);
    setVerifyError(null);
    setBlinkDetected(false);
    blinkAtRef.current = null;
    lastBoxCenterRef.current = null;
    missedFaceStreakRef.current = 0;
    earHistoryRef.current = [];
    liveMatchBlinkLockRef.current = false;
    autoVerifyLockRef.current = false;
    setAutoCaptureEnabled(true);
    setAutoCaptureSecondsLeft(AUTO_CAPTURE_WINDOW_SECONDS);
    setAutoCaptureTimedOut(false);
    liveMatchSeqRef.current += 1;
    setCheckingLiveMatch(false);
    setLiveFaceMatch(null);
    setLookingUp(true);
    try {
      const res = await apiFetch<LookupResponse>('/api/qr/attendance/lookup', {
        method: 'POST',
        skipAuth: true,
        body: JSON.stringify({
          qrToken: qrToken.trim(),
          rollNumber: rollNumber.trim(),
        }),
      });
      setLookupData(res);
      const firstUnmarked = res.activeSessions.find((s) => !s.alreadyMarked) || res.activeSessions[0];
      setSelectedSessionId(firstUnmarked?.id || '');
    } catch (err) {
      setLookupData(null);
      setLookupError(err instanceof Error ? err.message : 'Unable to find hall ticket number.');
    } finally {
      setLookingUp(false);
    }
  }

  async function handleVerifyFaceAndOpenDashboard(fromAuto = false) {
    if (!videoRef.current || !lookupData || verifying) return;
    if (securityBlock) {
      setVerifyError(securityBlock.message);
      return;
    }
    if (detectGeolocationTampering()) {
      const msg =
        'Location-changing script or tampered geolocation API detected. Disable Fake GPS / location spoofing apps to continue.';
      setSecurityBlock({ code: 'LOCATION_SPOOF_DETECTED', message: msg });
      setVerifyError(msg);
      reportSecurityBlock({ code: 'LOCATION_SPOOF_DETECTED', message: msg, detectedAt: Date.now() });
      return;
    }
    setVerifyError(null);

    if (locationRequired && !coords) {
      setVerifyError('Campus GPS coordinates are required before verifying attendance.');
      return;
    }

    if (requireClassroomPin && !/^\d{6}$/.test(classroomPin.trim())) {
      setVerifyError('Enter the live 6-digit Classroom Presence Code shown by your faculty.');
      return;
    }

    if (livenessRequired && !blinkDetected) {
      setVerifyError('Please blink naturally once so the liveness check detects eye motion.');
      return;
    }

    liveMatchSeqRef.current += 1;
    setCheckingLiveMatch(false);
    setVerifying(true);
    let scheduleAutoUnlock = false;
    try {
      const gpsPromise =
        locationRequired && navigator.geolocation
          ? new Promise<void>((resolve) => {
              navigator.geolocation.getCurrentPosition(
                (pos) => {
                  pushGeoSample(pos);
                  setCoords({ latitude: pos.coords.latitude, longitude: pos.coords.longitude });
                  resolve();
                },
                () => resolve(),
                { enableHighAccuracy: true, timeout: 1400, maximumAge: 0 }
              );
            })
          : Promise.resolve();

      const engine = faceEngineRef.current || (await import('../lib/faceEngine'));
      faceEngineRef.current = engine;

      const capturePromise = (async () => {
        const frames: FrameAnalysisResult[] = [];
        for (let i = 0; i < 3; i++) {
          if (i > 0) {
            await new Promise((r) => setTimeout(r, 90));
          }
          const frame = await engine.analyzeVideoFrame(videoRef.current!, true);
          if (frame.faceCount !== 1 || !engine.isValidFeatureVector(frame.descriptor)) {
            return { error: frame.guidanceMessage, frames: null };
          }
          if (!frame.lightingOk || !frame.centeringOk || !frame.sizeOk || !frame.poseOk) {
            return { error: frame.guidanceMessage, frames: null };
          }
          frames.push(frame);
        }
        return { error: null as string | null, frames };
      })();

      const signalsPromise = collectClientSecuritySignals(true);
      const [, captureResult, freshSignals] = await Promise.all([
        gpsPromise,
        capturePromise,
        signalsPromise,
      ]);
      clientSignalsRef.current = freshSignals;
      if (!captureResult.frames) {
        if (!fromAuto) setVerifyError(captureResult.error);
        scheduleAutoUnlock = fromAuto;
        return;
      }

      const capturedFrames = captureResult.frames;
      const d1 = capturedFrames[0].descriptor!;
      const d2 = capturedFrames[1].descriptor!;
      const d3 = capturedFrames[2].descriptor!;

      const pair12 = engine.computeNormalizedFaceDistance(d1, d2);
      const pair23 = engine.computeNormalizedFaceDistance(d2, d3);
      const pair13 = engine.computeNormalizedFaceDistance(d1, d3);
      if (pair12 > 0.22 || pair23 > 0.22 || pair13 > 0.22) {
        if (!fromAuto) {
          setVerifyError('Hold steady facing the camera during verification and retry.');
        }
        scheduleAutoUnlock = fromAuto;
        return;
      }

      const frameVariance = Math.max(pair12, pair23, pair13);

      let fbToken: string | null = null;
      if (auth.currentUser) {
        try {
          fbToken = await auth.currentUser.getIdToken(false);
        } catch {
          fbToken = null;
        }
      }

      const liveGeometries = capturedFrames
        .map((f) => f.landmarkGeometry)
        .filter((g): g is number[] => Array.isArray(g) && g.length === 12);

      const latestSample = geoSamplesRef.current[geoSamplesRef.current.length - 1];
      const res = await apiFetch<{
        token: string;
        marked: boolean;
        alreadyMarked: boolean;
        verificationMetrics?: {
          cosineSimilarity?: number;
          distance?: number;
          geometryChecked?: boolean;
          geometryMatched?: boolean;
          geometryDistance?: number | null;
          separationMargin?: number | null;
          stagesPassed?: string[];
        };
        message: string;
      }>('/api/qr/attendance/verify-and-mark', {
        method: 'POST',
        skipAuth: true,
        headers: fbToken ? { Authorization: `Bearer ${fbToken}` } : undefined,
        body: JSON.stringify({
          qrToken: qrToken.trim(),
          rollNumber: lookupData.student.rollNumber,
          sessionId: selectedSessionId || null,
          descriptor: d2,
          descriptors: [d1, d2, d3],
          ...(liveGeometries.length > 0 ? { landmarkGeometries: liveGeometries } : {}),
          livenessPassed: livenessRequired ? blinkDetected && frameVariance > 0.0002 : true,
          livenessSignals: {
            blinkDetected,
            headTurnDetected: true,
            frameVariance,
          },
          latitude: latestSample?.latitude ?? coords?.latitude ?? null,
          longitude: latestSample?.longitude ?? coords?.longitude ?? null,
          geolocationSamples: geoSamplesRef.current,
          clientSecuritySignals: freshSignals,
          ...(requireClassroomPin ? { classroomPin: classroomPin.trim() } : {}),
        }),
      });

      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
      }
      setAuthToken(res.token);
      if (res.marked) {
        broadcastDataChange('ATTENDANCE_MARKED');
      }
      window.history.replaceState({}, '', '/');
      const cosDetail =
        res.verificationMetrics?.cosineSimilarity !== undefined
          ? ` · Cosine Match ${Math.round(res.verificationMetrics.cosineSimilarity * 100)}%`
          : '';
      const distDetail =
        res.verificationMetrics?.distance !== undefined
          ? ` · Distance ${res.verificationMetrics.distance.toFixed(3)}`
          : '';
      const blinkDetail = livenessRequired && blinkDetected ? ' · Blink Liveness Verified' : '';
      setLiveFaceMatch({
        matched: true,
        faceId: lookupData.student.faceId || '',
        distance: res.verificationMetrics?.distance,
        cosineSimilarity: res.verificationMetrics?.cosineSimilarity,
        geometryChecked: res.verificationMetrics?.geometryChecked,
        geometryMatched: res.verificationMetrics?.geometryMatched,
        geometryDistance: res.verificationMetrics?.geometryDistance,
        separationMargin: res.verificationMetrics?.separationMargin,
        stagesPassed: res.verificationMetrics?.stagesPassed,
        message: res.message,
      });
      onAuthenticated(`${res.message}${cosDetail}${distDetail}${blinkDetail}`);
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        setVerifyError(err.message);
        if (
          err.code === 'VPN_OR_PROXY_DETECTED' ||
          err.code === 'LOCATION_SPOOF_DETECTED' ||
          err.code === 'IP_GEOLOCATION_MISMATCH' ||
          err.code === 'CAMPUS_NETWORK_REQUIRED'
        ) {
          autoVerifyLockRef.current = true;
          setSecurityBlock({ code: err.code, message: err.message });
        }
        if (err.code === 'LIVENESS_FAILED' || err.code === 'FACE_MISMATCH') {
          blinkAtRef.current = null;
          earHistoryRef.current = [];
          setBlinkDetected(false);
          liveMatchBlinkLockRef.current = false;
        }
        if (err.code === 'FACE_MISMATCH') {
          setLiveFaceMatch({
            matched: false,
            faceId: lookupData.student.faceId || '',
            message: err.message,
          });
        }
      } else {
        setVerifyError(err instanceof Error ? err.message : 'Face authentication failed.');
      }
    } finally {
      setVerifying(false);
      if (scheduleAutoUnlock) {
        window.setTimeout(() => {
          autoVerifyLockRef.current = false;
        }, 420);
      }
    }
  }

  const verifyAndOpenRef = useRef(handleVerifyFaceAndOpenDashboard);
  verifyAndOpenRef.current = handleVerifyFaceAndOpenDashboard;

  useEffect(() => {
    if (!autoCaptureEnabled || !lookupData || !cameraActive || !cameraReady || !modelsReady || verifying) {
      return;
    }
    if (autoVerifyLockRef.current) return;
    if (livenessRequired && !blinkDetected) return;
    if (!verifyPrereqsMet) return;
    if (
      !analysis ||
      analysis.faceCount !== 1 ||
      !analysis.lightingOk ||
      !analysis.centeringOk ||
      !analysis.sizeOk ||
      !analysis.poseOk ||
      analysis.livenessHeatmap?.spoofStatus === 'screen_glare_or_moire_risk'
    ) {
      return;
    }

    const t = window.setTimeout(() => {
      if (autoVerifyLockRef.current) return;
      autoVerifyLockRef.current = true;
      void verifyAndOpenRef.current(true);
    }, 90);
    return () => window.clearTimeout(t);
  }, [
    autoCaptureEnabled,
    lookupData,
    cameraActive,
    cameraReady,
    modelsReady,
    verifying,
    livenessRequired,
    blinkDetected,
    verifyPrereqsMet,
    analysis,
  ]);

  return (
    <div className="min-h-screen bg-transparent flex flex-col justify-center py-8 px-4">
      <div className="mx-auto w-full max-w-2xl bg-white/80 backdrop-blur-[2px] border border-slate-200 rounded-xl p-6 sm:p-8 shadow-sm space-y-5">
        <div className="flex items-center justify-between gap-3 pb-4 border-b border-slate-200">
          <div className="flex items-center gap-3 min-w-0">
            <img
              src={resolveCollegeLogoUrl(collegeSettings?.logoUrl)}
              alt="Swarna Bharathi Institute of Science and Technology Official Logo"
              referrerPolicy="no-referrer"
              className="official-logo-hd h-16 w-16 rounded-xl object-contain border border-slate-200 bg-white p-1 shadow-xs shrink-0"
            />
            <div className="min-w-0">
              <h1 className="text-base sm:text-lg font-bold text-slate-900 leading-tight truncate">
                {collegeSettings?.collegeName || 'Swarna Bharathi Institute of Science and Technology'}
              </h1>
              <p className="text-xs text-slate-500 mt-0.5">
                Smart Attendance Management System · QR Hall-Ticket Face Check-In
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onBackToLogin}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 hover:text-slate-900 shrink-0"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            Portal Login
          </button>
        </div>

        <RefreshBar
          compact
          label="Check-In & Session Status"
          lastUpdatedAt={lastUpdatedAt}
          isRefreshing={refreshingPublicInfo || checkingQr || lookingUp}
          onRefresh={async () => {
            await Promise.all([
              onRefreshPublicInfo ? Promise.resolve(onRefreshPublicInfo()) : Promise.resolve(),
              checkAttendanceQr(),
            ]);
            if (lookupData && rollNumber.trim()) {
              try {
                const res = await apiFetch<LookupResponse>('/api/qr/attendance/lookup', {
                  method: 'POST',
                  skipAuth: true,
                  body: JSON.stringify({ qrToken: qrToken.trim(), rollNumber: rollNumber.trim() }),
                });
                setLookupData(res);
                setLastUpdatedAt(new Date());
              } catch {
                // Keep existing lookup view if refresh fails
              }
            }
          }}
          defaultAutoRefreshSeconds={30}
        />

        {/* QR Token Banner */}
        <div className="rounded-lg border border-slate-200 bg-slate-50 p-3.5 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-semibold text-slate-800 flex items-center gap-1.5">
              <QrCode className="h-4 w-4 text-blue-700" />
              Attendance Check-In QR Token
            </span>
            <input
              type="text"
              value={qrToken}
              onChange={(e) => {
                setQrToken(e.target.value);
                setLookupData(null);
              }}
              placeholder="SBIT-ATTEND-CAMPUS"
              className="rounded border border-slate-300 bg-white px-2.5 py-1 text-xs font-mono-tabular w-56"
            />
          </div>
          {checkingQr && <p className="text-xs text-slate-500">Validating attendance QR code...</p>}
          {qrInfo && (
            <p className="text-xs text-emerald-700 font-medium">
              Verified Check-In QR: {qrInfo.label}
              {boundSession
                ? ` · ${boundSession.subjectCode || 'DAILY'} (${boundSession.className}, ${boundSession.startTime}–${boundSession.endTime})`
                : ''}
            </p>
          )}
          {qrError && <p className="text-xs text-red-600 font-medium">{qrError}</p>}
        </div>

        {/* Step 1: Enter Hall Ticket Number */}
        <form onSubmit={handleLookup} className="space-y-3">
          <label className="block text-xs font-semibold text-slate-700">
            Step 1: Enter Your Hall Ticket / Roll Number
          </label>
          <div className="flex flex-col sm:flex-row gap-2.5">
            <input
              type="text"
              required
              value={rollNumber}
              onChange={(e) => setRollNumber(e.target.value)}
              placeholder="e.g. 24SB1A0501"
              disabled={!qrInfo || lookingUp}
              className="flex-1 rounded-lg border border-slate-300 px-3.5 py-2.5 text-sm font-mono-tabular uppercase focus:outline-none focus:ring-2 focus:ring-blue-600"
            />
            <button
              type="submit"
              disabled={!qrInfo || lookingUp || !rollNumber.trim()}
              className="px-5 py-2.5 text-sm font-medium text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap"
            >
              {lookingUp ? 'Checking...' : 'Continue to Face Check-In'}
            </button>
          </div>
          {lookupError && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-700">
              {lookupError}
            </div>
          )}
        </form>

        {/* Step 2: Biometric Check / Camera Authentication */}
        {lookupData && (
          <div className="border-t border-slate-200 pt-5 space-y-4">
            <div className="rounded-lg border border-blue-200 bg-blue-50/60 px-4 py-3 flex flex-wrap items-center justify-between gap-2 text-xs">
              <div>
                <div className="font-bold text-slate-900 text-sm">{lookupData.student.fullName}</div>
                <div className="text-slate-600 font-mono-tabular">
                  {lookupData.student.rollNumber} · {lookupData.student.departmentCode} ·{' '}
                  {lookupData.student.className}
                </div>
              </div>
              <span
                className={`inline-flex items-center gap-1 font-semibold ${
                  lookupData.student.hasBiometrics ? 'text-emerald-700' : 'text-amber-700'
                }`}
              >
                <ShieldCheck className="h-4 w-4" />
                {lookupData.student.hasBiometrics
                  ? `Face ID Ready (${lookupData.student.faceId || 'Active'})`
                  : lookupData.student.reEnrollRequired
                    ? 'Face ID Re-Creation Required'
                    : 'Face ID Not Created Yet'}
              </span>
            </div>

            {lookupData.todaySchedule?.dayEval.isHoliday && (
              <div className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 flex items-start gap-2.5 text-xs text-amber-950">
                <CalendarOff className="h-4 w-4 text-amber-700 shrink-0 mt-0.5" />
                <div>
                  <div className="font-bold">
                    Today is a holiday: {lookupData.todaySchedule.dayEval.holidayTitle}. Attendance sessions are unavailable.
                  </div>
                  {lookupData.todaySchedule.dayEval.holidayReason && (
                    <div className="text-amber-900 mt-0.5">
                      Reason: {lookupData.todaySchedule.dayEval.holidayReason}
                    </div>
                  )}
                </div>
              </div>
            )}

            {lookupData.todaySchedule && !lookupData.todaySchedule.dayEval.isHoliday && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
                {[lookupData.todaySchedule.morning, lookupData.todaySchedule.afternoon].map((slot) => (
                  <div
                    key={slot.slot}
                    className={`rounded-lg border px-3 py-2.5 space-y-1 ${
                      slot.status === 'active'
                        ? 'border-blue-200 bg-blue-50/50'
                        : 'border-slate-200 bg-slate-50'
                    }`}
                  >
                    <div className="flex items-center justify-between font-semibold text-slate-900">
                      <span>{slot.slot === 'morning' ? 'Morning Session' : 'Afternoon Session'}</span>
                      <span className="font-mono-tabular text-[11px] text-slate-500 flex items-center gap-1">
                        <Clock className="h-3 w-3" />
                        {slot.startTime12h}–{slot.endTime12h}
                      </span>
                    </div>
                    <div className="text-slate-700">{slot.message}</div>
                  </div>
                ))}
              </div>
            )}

            {!lookupData.student.hasBiometrics ? (
              <div className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-xs text-amber-900 space-y-3">
                <p className="font-semibold">
                  {lookupData.student.reEnrollRequired
                    ? 'Security Upgrade: Face Re-Enrollment Required'
                    : 'One-Time Face Enrollment Required'}
                </p>
                <p className="leading-relaxed">
                  {lookupData.student.reEnrollRequired
                    ? 'Face verification precision was upgraded to prevent lookalike or relative matches. Please sign in once to your Student Portal to re-capture 3 live face samples.'
                    : "Your account is approved, but you haven't enrolled your live face template yet. Sign in once to your Student Portal to complete the 3-sample Face Enrollment. After that, you can mark attendance and open your dashboard here using only your Hall Ticket Number and Face Verification."}
                </p>
                <button
                  type="button"
                  onClick={onBackToLogin}
                  className="px-4 py-2 font-medium text-white bg-slate-900 rounded-lg hover:bg-slate-800"
                >
                  {lookupData.student.reEnrollRequired
                    ? 'Sign In to Re-Enroll Face'
                    : 'Sign In to Complete One-Time Face Enrollment'}
                </button>
              </div>
            ) : (
              <>
                {lookupData.activeSessions.length > 0 ? (
                  <div className="space-y-1.5">
                    <label className="block text-xs font-semibold text-slate-700">
                      Active Class Session
                    </label>
                    <select
                      value={selectedSessionId}
                      onChange={(e) => {
                        autoVerifyLockRef.current = false;
                        setSelectedSessionId(e.target.value);
                      }}
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs bg-white"
                    >
                      {lookupData.activeSessions.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.subjectCode || 'DAILY'} · {s.subjectName || 'Daily Session'} ({s.startTime}–{s.endTime} IST)
                          {s.alreadyMarked ? ' — Already Marked' : ''}
                        </option>
                      ))}
                    </select>
                  </div>
                ) : (
                  <div className="rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs text-slate-600">
                    No active attendance session is available for your class. Authenticating your face will
                    still verify your identity and open your Student Dashboard.
                  </div>
                )}

                {securityBlock && (
                  <div className="rounded-lg border-2 border-red-400 bg-red-50 px-4 py-3 text-xs text-red-950 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-bold flex items-center gap-1.5 text-red-900">
                        <AlertTriangle className="h-4 w-4 text-red-700 shrink-0" />
                        Check-In Blocked — VPN / Location-Changing App Detected
                      </span>
                      <button
                        type="button"
                        onClick={requestGps}
                        disabled={checkingGps}
                        className="px-2.5 py-1 rounded border border-red-300 bg-white font-semibold text-red-800 hover:bg-red-100 disabled:opacity-50"
                      >
                        {checkingGps ? 'Re-Checking...' : 'Re-Check Network & GPS'}
                      </button>
                    </div>
                    <p className="leading-relaxed">{securityBlock.message}</p>
                  </div>
                )}

                {selectedSessionId && (
                  <div
                    className={`rounded-lg border px-3.5 py-2.5 text-xs space-y-1 ${
                      locationError || isOutsideCampus
                        ? 'border-amber-300 bg-amber-50 text-amber-950'
                        : distanceFromCampus !== null
                          ? 'border-emerald-200 bg-emerald-50 text-emerald-950'
                          : 'border-slate-200 bg-slate-50 text-slate-700'
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-semibold">
                        Location Check:{' '}
                        {locationError
                          ? 'Unavailable'
                          : !locationRequired
                            ? 'Campus location check optional'
                            : distanceFromCampus !== null && collegeSettings
                              ? isOutsideCampus
                                ? `Outside Campus Geofence (${distanceFromCampus}m away; allowed ${collegeSettings.geofenceRadiusMeters}m)`
                                : `In Campus Range (${distanceFromCampus}m <= ${collegeSettings.geofenceRadiusMeters}m)`
                              : locationStatus}
                      </span>
                      {locationRequired && (
                        <button
                          type="button"
                          onClick={requestGps}
                          disabled={checkingGps}
                          className="px-2 py-0.5 rounded border border-current/25 bg-white/80 font-medium hover:bg-white disabled:opacity-50"
                        >
                          {checkingGps ? 'Checking...' : 'Retry GPS'}
                        </button>
                      )}
                    </div>
                    {locationError && <p>{locationError}</p>}
                    {isOutsideCampus && (
                      <p>
                        Attendance will be blocked by campus geofence (403) unless campus coordinates are updated in Super Admin Settings or you submit a Staff-Assisted request inside your Student Portal.
                      </p>
                    )}
                    {requireClassroomPin && (
                      <div className="pt-2 mt-2 border-t border-slate-200/80 flex flex-wrap items-center justify-between gap-2">
                        <label className="font-semibold text-slate-800">
                          Live 6-Digit Classroom Code (from Faculty/Projector):
                        </label>
                        <input
                          type="text"
                          inputMode="numeric"
                          maxLength={6}
                          value={classroomPin}
                          onChange={(e) => {
                            autoVerifyLockRef.current = false;
                            setClassroomPin(e.target.value.replace(/\D/g, '').slice(0, 6));
                          }}
                          placeholder="6-digit code"
                          className="w-36 rounded border border-slate-300 bg-white px-2.5 py-1 text-xs font-mono-tabular tracking-widest text-slate-900"
                        />
                      </div>
                    )}
                  </div>
                )}

                <div
                  className={`relative aspect-video w-full overflow-hidden rounded-lg bg-slate-900 border-2 transition-colors ${
                    analysis?.faceCount === 1 &&
                    analysis.lightingOk &&
                    analysis.centeringOk &&
                    analysis.sizeOk &&
                    analysis.poseOk
                      ? 'border-emerald-400 shadow-[0_0_0_2px_rgba(52,211,153,0.35)]'
                      : 'border-slate-200'
                  }`}
                >
                  <video
                    ref={videoRef}
                    playsInline
                    muted
                    className="h-full w-full object-cover scale-x-[-1]"
                  />
                  <div
                    className={`pointer-events-none absolute inset-3 rounded-lg border-2 transition-colors ${
                      analysis?.faceCount === 1 &&
                      analysis.lightingOk &&
                      analysis.centeringOk &&
                      analysis.sizeOk &&
                      analysis.poseOk
                        ? 'border-emerald-400/90'
                        : 'border-white/30 border-dashed'
                    }`}
                  />
                  <FaceLivenessHeatmapOverlay
                    videoRef={videoRef}
                    analysis={analysis}
                    cameraReady={cameraReady && modelsReady && !cameraError}
                    blinkDetected={blinkDetected}
                  />
                  {(!modelsReady || !cameraReady) && !cameraError && (
                    <div className="absolute inset-0 flex flex-col items-center justify-center bg-slate-900/80 text-white text-xs gap-2">
                      <RefreshCw className="h-5 w-5 animate-spin" />
                      <span>
                        {modelsReady
                          ? 'Starting camera stream...'
                          : 'Loading local face recognition models...'}
                      </span>
                    </div>
                  )}
                  {cameraError && (
                    <div className="absolute inset-0 flex items-center justify-center bg-slate-900/90 p-4 text-center text-xs text-red-300">
                      {cameraError}
                    </div>
                  )}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-xs">
                  <div className="rounded-lg border border-slate-200 p-2.5">
                    <div className="text-slate-500">1. Face Detection</div>
                    <div className="font-semibold text-slate-900 mt-0.5">
                      {analysis
                        ? analysis.faceCount === 1
                          ? '1 Face Detected'
                          : analysis.faceCount === 0
                            ? 'Scanning Anywhere...'
                            : `${analysis.faceCount} Faces (Rejected)`
                        : 'Analyzing...'}
                    </div>
                  </div>
                  <div className="rounded-lg border border-slate-200 p-2.5">
                    <div className="text-slate-500">2. Lighting & Tracking</div>
                    <div
                      className={`font-semibold mt-0.5 ${
                        analysis?.lightingOk && analysis.centeringOk && analysis.sizeOk && analysis.poseOk
                          ? 'text-emerald-700'
                          : 'text-slate-900'
                      }`}
                    >
                      {analysis?.lightingOk && analysis.centeringOk && analysis.sizeOk && analysis.poseOk
                        ? 'Green Ready · Face Locked'
                        : analysis?.guidanceMessage || 'Show face anywhere in frame'}
                    </div>
                  </div>
                  <div className="rounded-lg border border-slate-200 p-2.5">
                    <div className="text-slate-500">3. Blink & Liveness</div>
                    <div
                      className={`font-semibold mt-0.5 ${
                        livenessRequired && blinkDetected ? 'text-emerald-700' : 'text-slate-900'
                      }`}
                    >
                      {livenessRequired
                        ? blinkDetected
                          ? 'Blink Verified'
                          : 'Blink Once Naturally'
                        : 'Optional'}
                    </div>
                    {livenessRequired && (
                      <div className="text-[11px] text-slate-500 mt-0.5 font-mono-tabular">
                        {analysis?.ear != null ? `EAR ${analysis.ear.toFixed(2)} · ` : ''}
                        {blinkDetected ? 'EAR dip held for 20s lock' : 'Awaiting eye blink dip'}
                      </div>
                    )}
                  </div>
                </div>

                <div
                  className={`rounded-lg border px-3.5 py-2.5 text-xs flex items-start gap-2.5 transition-colors ${
                    liveFaceMatch
                      ? liveFaceMatch.matched
                        ? 'border-emerald-300 bg-emerald-50 text-emerald-950'
                        : 'border-red-300 bg-red-50 text-red-950'
                      : checkingLiveMatch
                        ? 'border-blue-200 bg-blue-50 text-blue-950'
                        : 'border-slate-200 bg-slate-50 text-slate-700'
                  }`}
                >
                  {liveFaceMatch ? (
                    liveFaceMatch.matched ? (
                      <CheckCircle2 className="h-4 w-4 text-emerald-700 shrink-0 mt-0.5" />
                    ) : (
                      <AlertTriangle className="h-4 w-4 text-red-700 shrink-0 mt-0.5" />
                    )
                  ) : checkingLiveMatch ? (
                    <RefreshCw className="h-4 w-4 text-blue-700 animate-spin shrink-0 mt-0.5" />
                  ) : (
                    <ShieldCheck className="h-4 w-4 text-slate-500 shrink-0 mt-0.5" />
                  )}
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="text-slate-500">4. Face Match Verification</div>
                    <div className="font-bold text-slate-900">
                      {checkingLiveMatch
                        ? 'Checking Face Match...'
                        : liveFaceMatch
                          ? liveFaceMatch.matched
                            ? `Face Matched${liveFaceMatch.faceId ? ` (${liveFaceMatch.faceId})` : ''}`
                            : `Face Not Matched${liveFaceMatch.faceId ? ` (${liveFaceMatch.faceId})` : ''}`
                          : livenessRequired && !blinkDetected
                            ? 'Waiting for Blink Verification'
                            : 'Ready to Check Face Match'}
                    </div>
                    <div className="text-[11px] opacity-85">
                      {checkingLiveMatch
                        ? 'Comparing live camera face against enrolled Face ID...'
                        : liveFaceMatch
                          ? liveFaceMatch.message
                          : livenessRequired && !blinkDetected
                            ? 'Blink naturally once above to check whether your face matches or not.'
                            : 'Hold steady facing the camera to confirm whether your face matches.'}
                    </div>
                    {liveFaceMatch && liveFaceMatch.distance !== undefined && (
                      <div className="text-[11px] font-mono-tabular opacity-85 space-y-0.5 pt-0.5">
                        <div>
                          Distance: {liveFaceMatch.distance.toFixed(3)}
                          {liveFaceMatch.threshold !== undefined
                            ? ` / ${liveFaceMatch.threshold.toFixed(2)}`
                            : ''}
                          {liveFaceMatch.cosineSimilarity !== undefined
                            ? ` · Cosine: ${(liveFaceMatch.cosineSimilarity * 100).toFixed(1)}%`
                            : ''}
                        </div>
                        {(liveFaceMatch.geometryChecked ||
                          liveFaceMatch.separationMargin !== undefined) && (
                          <div>
                            {liveFaceMatch.geometryChecked
                              ? `68-Pt Geometry: ${
                                  liveFaceMatch.geometryMatched ? 'Verified' : 'Mismatch'
                                }${
                                  liveFaceMatch.geometryDistance != null
                                    ? ` (Δ ${liveFaceMatch.geometryDistance.toFixed(3)})`
                                    : ''
                                }`
                              : '128D Vector Cross-Ref'}
                            {liveFaceMatch.separationMargin != null
                              ? ` · 1:N Margin: +${liveFaceMatch.separationMargin.toFixed(3)}`
                              : ''}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>

                {verifyError && (
                  <div className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-800 flex items-start gap-2">
                    <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                    <span>{verifyError}</span>
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-blue-200 bg-blue-50/70 px-3.5 py-2 text-xs">
                  <div className="flex items-center gap-2 text-blue-950">
                    <Camera className="h-3.5 w-3.5 text-blue-700 shrink-0" />
                    <span className="font-medium">
                      {!autoCaptureEnabled
                        ? autoCaptureTimedOut
                          ? '20s Auto-Capture window ended — click Restart 20s Auto-Capture or verify manually below.'
                          : 'Auto-Capture paused — click the button below to verify manually.'
                        : verifying
                          ? `Auto-checking face & marking attendance (${autoCaptureSecondsLeft}s left)...`
                          : !verifyPrereqsMet
                            ? 'Auto-Capture armed (20s) — waiting for GPS / 6-digit classroom code.'
                            : livenessRequired && !blinkDetected
                              ? `Auto-Capture (${autoCaptureSecondsLeft}s) — blink once anywhere in view to auto-verify.`
                              : `Auto-Capture (${autoCaptureSecondsLeft}s) — verifying face & marking attendance...`}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      const next = autoCaptureTimedOut ? true : !autoCaptureEnabled;
                      autoVerifyLockRef.current = false;
                      liveMatchBlinkLockRef.current = false;
                      if (next) {
                        setAutoCaptureSecondsLeft(AUTO_CAPTURE_WINDOW_SECONDS);
                        setAutoCaptureTimedOut(false);
                        setVerifyError(null);
                      }
                      setAutoCaptureEnabled(next);
                    }}
                    className={`px-2.5 py-1 rounded border font-semibold transition-colors ${
                      autoCaptureEnabled
                        ? 'border-blue-300 bg-white text-blue-800 hover:bg-blue-100'
                        : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-100'
                    }`}
                  >
                    {autoCaptureTimedOut
                      ? 'Restart 20s Auto-Capture'
                      : `Auto-Capture: ${autoCaptureEnabled ? `ON (${autoCaptureSecondsLeft}s)` : 'OFF'}`}
                  </button>
                </div>

                <div className="flex justify-end">
                  <button
                    type="button"
                    disabled={!cameraReady || !modelsReady || verifying || Boolean(securityBlock)}
                    onClick={() => {
                      autoVerifyLockRef.current = true;
                      void handleVerifyFaceAndOpenDashboard();
                    }}
                    className="inline-flex items-center gap-2 px-5 py-2.5 text-sm font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800 disabled:opacity-50"
                  >
                    {verifying ? (
                      <>
                        <RefreshCw className="h-4 w-4 animate-spin" />
                        Authenticating & Opening Dashboard...
                      </>
                    ) : selectedSessionId ? (
                      <>
                        <Camera className="h-4 w-4" />
                        Authenticate Face, Mark Attendance & Open Dashboard
                      </>
                    ) : (
                      <>
                        <CheckCircle2 className="h-4 w-4" />
                        Authenticate Face & Open Student Dashboard
                      </>
                    )}
                  </button>
                </div>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
