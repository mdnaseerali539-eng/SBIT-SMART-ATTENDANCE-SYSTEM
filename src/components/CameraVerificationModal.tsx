import React, { useEffect, useRef, useState } from 'react';
import {
  Camera,
  CheckCircle2,
  AlertTriangle,
  ShieldCheck,
  SlidersHorizontal,
  X,
  RefreshCw,
} from 'lucide-react';
import {
  analyzeVideoFrame,
  computeNormalizedFaceDistance,
  ensureFaceModelsLoaded,
  evaluateBlinkInHistory,
  FrameAnalysisResult,
  isValidFeatureVector,
  resetFaceLivenessStream,
} from '../lib/faceEngine';
import { apiFetch, ApiError } from '../lib/api';
import { FaceLivenessHeatmapOverlay } from './FaceLivenessHeatmapOverlay';
import { FaceCalibrationModal } from './FaceCalibrationModal';
import { OFFICIAL_COLLEGE_LOGO_URL } from '../lib/branding';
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

interface GeolocationSamplePayload {
  latitude: number;
  longitude: number;
  accuracy: number | null;
  altitude: number | null;
  altitudeAccuracy: number | null;
  speed: number | null;
  heading: number | null;
  timestamp: number;
}

interface CameraVerificationModalProps {
  mode: 'enroll' | 'verify' | 'test';
  faceId?: string | null;
  sessionId?: string;
  sessionLabel?: string;
  locationRequired?: boolean;
  livenessRequired?: boolean;
  requireClassroomPin?: boolean;
  campusLocation?: {
    latitude: number;
    longitude: number;
    radiusMeters: number;
  } | null;
  onClose: () => void;
  onSuccess: (message: string) => void;
  onRequestAssistedFallback?: (sessionId: string, reason: string, type: 'location_bypass' | 'liveness_assisted') => void;
}

export const CameraVerificationModal: React.FC<CameraVerificationModalProps> = ({
  mode,
  faceId = null,
  sessionId,
  sessionLabel,
  locationRequired = false,
  livenessRequired = true,
  requireClassroomPin = false,
  campusLocation = null,
  onClose,
  onSuccess,
  onRequestAssistedFallback,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const timerRef = useRef<number | null>(null);

  const [consentAccepted, setConsentAccepted] = useState(mode !== 'enroll');
  const [showCalibrationHelper, setShowCalibrationHelper] = useState(false);
  const [modelsReady, setModelsReady] = useState(false);
  const [cameraReady, setCameraReady] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);

  const [analysis, setAnalysis] = useState<FrameAnalysisResult | null>(null);
  const [samples, setSamples] = useState<number[][]>([]);
  const [sampleGeometries, setSampleGeometries] = useState<number[][]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<{
    faceId: string;
    matched: boolean;
    distance: number;
    threshold: number;
    confidence: number;
    cosineSimilarity?: number;
    geometryChecked?: boolean;
    geometryMatched?: boolean;
    geometryDistance?: number | null;
    separationMargin?: number | null;
    stagesPassed?: string[];
    message: string;
  } | null>(null);

  // Liveness tracking states (real landmark checks + anti-swap TTL)
  const [blinkDetected, setBlinkDetected] = useState(false);
  const [headTurnDetected, setHeadTurnDetected] = useState(false);
  const earHistoryRef = useRef<number[]>([]);
  const yawHistoryRef = useRef<number[]>([]);
  const blinkAtRef = useRef<number | null>(null);
  const lastBoxCenterRef = useRef<{ x: number; y: number } | null>(null);
  const missedFaceStreakRef = useRef(0);
  const spoofStreakRef = useRef(0);

  // Live face match status (shown directly below Blink & Liveness)
  const [checkingLiveMatch, setCheckingLiveMatch] = useState(false);
  const [liveFaceMatch, setLiveFaceMatch] = useState<{
    matched: boolean;
    faceId: string;
    distance?: number;
    threshold?: number;
    confidence?: number;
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

  // Automatic capture & check controls (20-second guided auto-capture window)
  const AUTO_CAPTURE_WINDOW_SECONDS = 20;
  const [autoCaptureEnabled, setAutoCaptureEnabled] = useState(true);
  const [autoCaptureSecondsLeft, setAutoCaptureSecondsLeft] = useState(AUTO_CAPTURE_WINDOW_SECONDS);
  const [autoCaptureTimedOut, setAutoCaptureTimedOut] = useState(false);
  const autoSubmitLockRef = useRef(false);
  const prevBlinkDetectedRef = useRef(false);
  const staticDupCountRef = useRef(0);

  // Location & anti-spoof telemetry state (requested ONLY during verify mode if enabled)
  const [coords, setCoords] = useState<{ latitude: number; longitude: number } | null>(null);
  const geoSamplesRef = useRef<GeolocationSamplePayload[]>([]);
  const [classroomPin, setClassroomPin] = useState('');
  const [locationStatus, setLocationStatus] = useState<string>(
    locationRequired ? 'Requesting campus location...' : 'Campus location check optional'
  );
  const [locationError, setLocationError] = useState<string | null>(null);
  const [checkingGps, setCheckingGps] = useState(false);
  const [securityBlock, setSecurityBlock] = useState<{ code: string; message: string } | null>(null);
  const clientSignalsRef = useRef<ClientSecuritySignals | null>(null);

  const pushGeoSample = React.useCallback((pos: GeolocationPosition) => {
    const sample: GeolocationSamplePayload = {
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
    const next = [...geoSamplesRef.current.slice(-4), sample];
    geoSamplesRef.current = next;
  }, []);

  const runPreflightLocationSecurityCheck = React.useCallback(
    async (lat: number | null, lng: number | null) => {
      if (mode !== 'verify') return;
      try {
        const signals = await collectClientSecuritySignals(true);
        clientSignalsRef.current = signals;
        const preflight = await apiFetch<{
          allowed: boolean;
          code: string | null;
          error: string | null;
        }>('/api/student/attendance/location-security-check', {
          method: 'POST',
          body: JSON.stringify({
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
          autoSubmitLockRef.current = true;
          setSecurityBlock({ code: preflight.code, message: msg });
          setErrorCode(preflight.code);
          setErrorMsg(msg);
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
        // Defer transient check failures to authoritative submit endpoint
      }
    },
    [mode]
  );

  const requestGps = React.useCallback(() => {
    if (mode !== 'verify') return;
    if (!locationRequired) {
      void runPreflightLocationSecurityCheck(null, null);
      return;
    }
    if (!navigator.geolocation) {
      setLocationError('Geolocation is not supported by this browser.');
      return;
    }
    autoSubmitLockRef.current = false;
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
      void runPreflightLocationSecurityCheck(pos.coords.latitude, pos.coords.longitude);
    };

    const onFinalError = (err: GeolocationPositionError) => {
      setCheckingGps(false);
      setLocationError(
        `Location permission denied or unavailable (${err.message}). You can retry GPS or request staff-assisted attendance below.`
      );
      void runPreflightLocationSecurityCheck(null, null);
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
  }, [mode, locationRequired, pushGeoSample, runPreflightLocationSecurityCheck]);

  useEffect(() => {
    requestGps();
  }, [requestGps]);

  const distanceFromCampus =
    coords && campusLocation
      ? calcDistanceMeters(
          coords.latitude,
          coords.longitude,
          campusLocation.latitude,
          campusLocation.longitude
        )
      : null;
  const isOutsideCampus =
    locationRequired &&
    distanceFromCampus !== null &&
    campusLocation !== null &&
    distanceFromCampus > campusLocation.radiusMeters;

  useEffect(() => {
    if (!consentAccepted || showCalibrationHelper) return;
    let cancelled = false;

    async function startCameraAndModels() {
      try {
        await ensureFaceModelsLoaded();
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
        const msg = err instanceof Error ? err.message : 'Unable to access camera';
        setCameraError(`Camera initialization failed: ${msg}. Please allow camera permission.`);
      }
    }

    startCameraAndModels();

    return () => {
      cancelled = true;
      setCameraReady(false);
      resetFaceLivenessStream();
      if (timerRef.current) window.clearTimeout(timerRef.current);
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
      }
    };
  }, [consentAccepted, showCalibrationHelper]);

  // Continuous tight non-overlapping frame loop (~12-20 fps so natural blinks are caught reliably on the first blink)
  useEffect(() => {
    if (!cameraReady || !modelsReady || submitting) return;
    let cancelled = false;

    const tick = async () => {
      if (cancelled) return;
      if (videoRef.current && videoRef.current.readyState >= 2) {
        try {
          const res = await analyzeVideoFrame(videoRef.current, false);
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
            yawHistoryRef.current = [];
            blinkAtRef.current = null;
            setBlinkDetected(false);
            setHeadTurnDetected(false);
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
              const blinkEval = evaluateBlinkInHistory(earHistoryRef.current, res.ear);
              earHistoryRef.current = blinkEval.history;
              if (blinkEval.blinkDetected) {
                blinkAtRef.current = now;
                setBlinkDetected(true);
              }
            }
            if (res.yawRatio !== null) {
              yawHistoryRef.current.push(res.yawRatio);
              if (yawHistoryRef.current.length > 30) yawHistoryRef.current.shift();
              const minYaw = Math.min(...yawHistoryRef.current);
              const maxYaw = Math.max(...yawHistoryRef.current);
              if (maxYaw - minYaw >= 0.06) {
                setHeadTurnDetected(true);
              }
            }
          }
        } catch {
          // Skip transient frame read issues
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
  }, [cameraReady, modelsReady, submitting]);

  // Unlock auto-verify whenever a fresh natural blink is detected
  useEffect(() => {
    if (blinkDetected && !prevBlinkDetectedRef.current) {
      autoSubmitLockRef.current = false;
    }
    prevBlinkDetectedRef.current = blinkDetected;
  }, [blinkDetected]);

  const verifyPrereqsMet =
    !securityBlock &&
    (!locationRequired || Boolean(coords)) &&
    (!requireClassroomPin || /^\d{6}$/.test(classroomPin.trim()));

  // Guided Auto-Capture countdown window
  useEffect(() => {
    if (
      !autoCaptureEnabled ||
      !consentAccepted ||
      showCalibrationHelper ||
      !cameraReady ||
      !modelsReady ||
      submitting
    ) {
      return;
    }
    if (mode === 'verify' && !verifyPrereqsMet) return;
    if (mode === 'test' && testResult?.matched) return;
    if (mode === 'enroll' && samples.length >= 3) return;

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
    consentAccepted,
    showCalibrationHelper,
    cameraReady,
    modelsReady,
    submitting,
    mode,
    verifyPrereqsMet,
    testResult?.matched,
    samples.length,
  ]);

  // Automatic live face match check once blink & framing pass (without clearing blink lock)
  useEffect(() => {
    if (mode === 'enroll') return;
    if (!cameraReady || !modelsReady || submitting) return;
    if (livenessRequired && !blinkDetected) return;
    if (
      mode === 'verify' &&
      autoCaptureEnabled &&
      verifyPrereqsMet &&
      !autoSubmitLockRef.current
    ) {
      // Auto-verify will immediately capture & mark attendance without a redundant pre-check call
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

    void (async () => {
      setCheckingLiveMatch(true);
      try {
        const captured: FrameAnalysisResult[] = [];
        for (let i = 0; i < 3; i++) {
          if (seq !== liveMatchSeqRef.current || !videoRef.current) return;
          if (i > 0) await new Promise((r) => setTimeout(r, 90));
          if (seq !== liveMatchSeqRef.current || !videoRef.current) return;
          const frame = await analyzeVideoFrame(videoRef.current, true);
          if (
            frame.faceCount !== 1 ||
            !isValidFeatureVector(frame.descriptor) ||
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
        const pair12 = computeNormalizedFaceDistance(d1, d2);
        const pair23 = computeNormalizedFaceDistance(d2, d3);
        const pair13 = computeNormalizedFaceDistance(d1, d3);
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
          confidence: number;
          cosineSimilarity?: number;
          geometryChecked?: boolean;
          geometryMatched?: boolean;
          geometryDistance?: number | null;
          separationMargin?: number | null;
          stagesPassed?: string[];
          message: string;
        }>('/api/student/biometrics/test-match', {
          method: 'POST',
          body: JSON.stringify({
            descriptor: d2,
            descriptors: [d1, d2, d3],
            ...(liveGeometries.length > 0 ? { landmarkGeometries: liveGeometries } : {}),
            livenessPassed: livenessRequired ? blinkDetected && frameVariance > 0.0002 : true,
            livenessSignals: {
              blinkDetected,
              headTurnDetected,
              frameVariance,
            },
          }),
        });

        if (seq !== liveMatchSeqRef.current) return;
        setLiveFaceMatch(resp);
        if (mode === 'test') {
          setTestResult(resp);
        }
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
    mode,
    cameraReady,
    modelsReady,
    submitting,
    livenessRequired,
    blinkDetected,
    headTurnDetected,
    analysis,
    autoCaptureEnabled,
    verifyPrereqsMet,
  ]);

  async function handleCaptureEnrollmentSample(fromAuto = false) {
    if (!videoRef.current || submitting) return;
    if (!fromAuto) {
      autoSubmitLockRef.current = false;
      staticDupCountRef.current = 0;
    }
    if (!fromAuto) {
      setErrorMsg(null);
    }
    setSubmitting(true);
    try {
      const res = await analyzeVideoFrame(videoRef.current, true);
      if (res.faceCount !== 1 || !isValidFeatureVector(res.descriptor)) {
        if (!fromAuto) setErrorMsg(res.guidanceMessage);
        return;
      }
      if (!res.lightingOk || !res.centeringOk || !res.sizeOk || !res.poseOk) {
        if (!fromAuto) setErrorMsg(res.guidanceMessage);
        return;
      }
      for (const prevSample of samples) {
        const sampleDist = computeNormalizedFaceDistance(prevSample, res.descriptor);
        if (sampleDist < 0.00025) {
          staticDupCountRef.current += 1;
          if (staticDupCountRef.current >= 4) {
            autoSubmitLockRef.current = true;
            setErrorMsg(
              'Duplicate static frame detected. Move slightly and capture a fresh live frame.'
            );
          } else if (!fromAuto) {
            setErrorMsg(
              'Duplicate static frame detected. Move slightly and capture a fresh live frame.'
            );
          }
          return;
        }
        if (sampleDist > 0.22) {
          if (fromAuto) {
            // Restart smoothly with this fresh sample instead of stalling auto-capture
            staticDupCountRef.current = 0;
            setSamples([res.descriptor]);
            setSampleGeometries(
              res.landmarkGeometry && res.landmarkGeometry.length === 12
                ? [res.landmarkGeometry]
                : []
            );
            return;
          }
          setErrorMsg(
            'Face did not match the earlier sample closely enough. Keep only your own face straight in steady light and retry.'
          );
          return;
        }
      }
      setErrorMsg(null);
      staticDupCountRef.current = 0;
      const nextSamples = [...samples, res.descriptor];
      const nextGeometries =
        res.landmarkGeometry && res.landmarkGeometry.length === 12
          ? [...sampleGeometries, res.landmarkGeometry]
          : sampleGeometries;
      setSamples(nextSamples);
      setSampleGeometries(nextGeometries);

      if (nextSamples.length >= 3) {
        try {
          const resp = await apiFetch<{ message: string; faceId?: string }>('/api/student/biometrics/enroll', {
            method: 'POST',
            body: JSON.stringify({
              consentGiven: true,
              descriptors: nextSamples,
              ...(nextGeometries.length > 0 ? { landmarkGeometries: nextGeometries } : {}),
            }),
          });
          onSuccess(resp.message);
        } catch (enrollErr) {
          autoSubmitLockRef.current = true;
          throw enrollErr;
        }
      }
    } catch (err: unknown) {
      if (err instanceof ApiError && err.code === 'DUPLICATE_FACE_EMBEDDING') {
        setSamples([]);
        setSampleGeometries([]);
        setErrorCode(err.code);
        autoSubmitLockRef.current = true;
      }
      setErrorMsg(err instanceof Error ? err.message : 'Enrollment sample failed.');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleTestFaceIdMatch() {
    if (!videoRef.current || submitting) return;
    setErrorMsg(null);
    setErrorCode(null);
    setTestResult(null);

    if (livenessRequired && !blinkDetected) {
      setErrorMsg('Please blink naturally once so the liveness check detects eye motion.');
      return;
    }

    liveMatchSeqRef.current += 1;
    setCheckingLiveMatch(false);
    setSubmitting(true);
    try {
      const capturedFrames: FrameAnalysisResult[] = [];
      for (let i = 0; i < 3; i++) {
        if (i > 0) {
          await new Promise((r) => setTimeout(r, 90));
        }
        const frame = await analyzeVideoFrame(videoRef.current, true);
        if (frame.faceCount !== 1 || !isValidFeatureVector(frame.descriptor)) {
          setErrorMsg(frame.guidanceMessage);
          return;
        }
        if (!frame.lightingOk || !frame.centeringOk || !frame.sizeOk || !frame.poseOk) {
          setErrorMsg(frame.guidanceMessage);
          return;
        }
        capturedFrames.push(frame);
      }

      const d1 = capturedFrames[0].descriptor!;
      const d2 = capturedFrames[1].descriptor!;
      const d3 = capturedFrames[2].descriptor!;

      const pair12 = computeNormalizedFaceDistance(d1, d2);
      const pair23 = computeNormalizedFaceDistance(d2, d3);
      const pair13 = computeNormalizedFaceDistance(d1, d3);
      if (pair12 > 0.22 || pair23 > 0.22 || pair13 > 0.22) {
        liveMatchBlinkLockRef.current = false;
        setLiveFaceMatch(null);
        setErrorMsg('Hold one face steady facing the camera during the check and retry.');
        return;
      }

      const frameVariance = Math.max(pair12, pair23, pair13);

      const liveGeometries = capturedFrames
        .map((f) => f.landmarkGeometry)
        .filter((g): g is number[] => Array.isArray(g) && g.length === 12);

      const resp = await apiFetch<{
        faceId: string;
        matched: boolean;
        distance: number;
        threshold: number;
        confidence: number;
        cosineSimilarity?: number;
        geometryChecked?: boolean;
        geometryMatched?: boolean;
        geometryDistance?: number | null;
        separationMargin?: number | null;
        stagesPassed?: string[];
        message: string;
      }>('/api/student/biometrics/test-match', {
        method: 'POST',
        body: JSON.stringify({
          descriptor: d2,
          descriptors: [d1, d2, d3],
          ...(liveGeometries.length > 0 ? { landmarkGeometries: liveGeometries } : {}),
          livenessPassed: livenessRequired ? blinkDetected && frameVariance > 0.0002 : true,
          livenessSignals: {
            blinkDetected,
            headTurnDetected,
            frameVariance,
          },
        }),
      });

      setTestResult(resp);
      setLiveFaceMatch(resp);
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        setErrorMsg(err.message);
        setErrorCode(err.code || null);
      } else {
        setErrorMsg(err instanceof Error ? err.message : 'Face ID check failed.');
      }
    } finally {
      blinkAtRef.current = null;
      earHistoryRef.current = [];
      yawHistoryRef.current = [];
      setBlinkDetected(false);
      setHeadTurnDetected(false);
      liveMatchBlinkLockRef.current = false;
      setSubmitting(false);
    }
  }

  async function handleVerifyAndMarkAttendance(fromAuto = false) {
    if (!videoRef.current || !sessionId || submitting) return;
    if (securityBlock) {
      setErrorMsg(securityBlock.message);
      setErrorCode(securityBlock.code);
      return;
    }
    if (detectGeolocationTampering()) {
      const msg =
        'Location-changing script or tampered geolocation API detected. Disable Fake GPS / location spoofing apps to continue.';
      setSecurityBlock({ code: 'LOCATION_SPOOF_DETECTED', message: msg });
      setErrorMsg(msg);
      setErrorCode('LOCATION_SPOOF_DETECTED');
      reportSecurityBlock({ code: 'LOCATION_SPOOF_DETECTED', message: msg, detectedAt: Date.now() });
      return;
    }
    setErrorMsg(null);
    setErrorCode(null);

    if (locationRequired && !coords) {
      setErrorMsg('Campus location coordinates are required before verifying your face.');
      setErrorCode('LOCATION_REQUIRED');
      return;
    }

    if (requireClassroomPin && !/^\d{6}$/.test(classroomPin.trim())) {
      setErrorMsg('Enter the live 6-digit Classroom Presence Code shown by your faculty.');
      setErrorCode('CLASSROOM_PIN_REQUIRED');
      return;
    }

    if (livenessRequired && !blinkDetected) {
      setErrorMsg('Please blink naturally once so the liveness check detects eye motion.');
      return;
    }

    liveMatchSeqRef.current += 1;
    setCheckingLiveMatch(false);
    setSubmitting(true);
    let scheduleAutoUnlock = false;
    try {
      // Grab a fresh second GPS sample in parallel with capturing the 3 live face frames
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

      const capturePromise = (async () => {
        const frames: FrameAnalysisResult[] = [];
        for (let i = 0; i < 3; i++) {
          if (i > 0) {
            await new Promise((r) => setTimeout(r, 90));
          }
          const frame = await analyzeVideoFrame(videoRef.current!, true);
          if (frame.faceCount !== 1 || !isValidFeatureVector(frame.descriptor)) {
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
        if (!fromAuto) setErrorMsg(captureResult.error);
        scheduleAutoUnlock = fromAuto;
        return;
      }

      const capturedFrames = captureResult.frames;
      const d1 = capturedFrames[0].descriptor!;
      const d2 = capturedFrames[1].descriptor!;
      const d3 = capturedFrames[2].descriptor!;

      const pair12 = computeNormalizedFaceDistance(d1, d2);
      const pair23 = computeNormalizedFaceDistance(d2, d3);
      const pair13 = computeNormalizedFaceDistance(d1, d3);
      if (pair12 > 0.22 || pair23 > 0.22 || pair13 > 0.22) {
        if (!fromAuto) {
          setErrorMsg('Hold steady facing the camera during verification and retry.');
        }
        scheduleAutoUnlock = fromAuto;
        return;
      }

      const frameVariance = Math.max(pair12, pair23, pair13);

      const liveGeometries = capturedFrames
        .map((f) => f.landmarkGeometry)
        .filter((g): g is number[] => Array.isArray(g) && g.length === 12);

      const latestSample = geoSamplesRef.current[geoSamplesRef.current.length - 1];
      const resp = await apiFetch<{
        message: string;
        verificationMetrics?: {
          cosineSimilarity?: number;
          distance?: number;
          geometryChecked?: boolean;
          geometryMatched?: boolean;
          geometryDistance?: number | null;
          separationMargin?: number | null;
          stagesPassed?: string[];
        };
        record: { markedAtIST: string };
      }>('/api/student/attendance/mark', {
        method: 'POST',
        body: JSON.stringify({
          sessionId,
          descriptor: d2,
          descriptors: [d1, d2, d3],
          ...(liveGeometries.length > 0 ? { landmarkGeometries: liveGeometries } : {}),
          livenessPassed: livenessRequired ? blinkDetected && frameVariance > 0.0002 : true,
          livenessSignals: {
            blinkDetected,
            headTurnDetected,
            frameVariance,
          },
          latitude: latestSample?.latitude ?? coords?.latitude ?? null,
          longitude: latestSample?.longitude ?? coords?.longitude ?? null,
          geolocationSamples: geoSamplesRef.current,
          clientSecuritySignals: freshSignals,
          ...(requireClassroomPin ? { classroomPin: classroomPin.trim() } : {}),
        }),
      });

      const cosPct =
        resp.verificationMetrics?.cosineSimilarity !== undefined
          ? ` · Cosine Match ${Math.round(resp.verificationMetrics.cosineSimilarity * 100)}%`
          : '';
      const distText =
        resp.verificationMetrics?.distance !== undefined
          ? ` · Distance ${resp.verificationMetrics.distance.toFixed(3)}`
          : '';
      const blinkText = livenessRequired
        ? blinkDetected
          ? ' · Blink Liveness Verified'
          : ''
        : '';
      setLiveFaceMatch({
        matched: true,
        faceId: faceId || '',
        distance: resp.verificationMetrics?.distance,
        cosineSimilarity: resp.verificationMetrics?.cosineSimilarity,
        geometryChecked: resp.verificationMetrics?.geometryChecked,
        geometryMatched: resp.verificationMetrics?.geometryMatched,
        geometryDistance: resp.verificationMetrics?.geometryDistance,
        separationMargin: resp.verificationMetrics?.separationMargin,
        stagesPassed: resp.verificationMetrics?.stagesPassed,
        message: resp.message,
      });
      onSuccess(`${resp.message} (${resp.record.markedAtIST}${cosPct}${distText}${blinkText})`);
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        setErrorMsg(err.message);
        setErrorCode(err.code || null);
        if (
          err.code === 'VPN_OR_PROXY_DETECTED' ||
          err.code === 'LOCATION_SPOOF_DETECTED' ||
          err.code === 'IP_GEOLOCATION_MISMATCH' ||
          err.code === 'CAMPUS_NETWORK_REQUIRED'
        ) {
          autoSubmitLockRef.current = true;
          setSecurityBlock({ code: err.code, message: err.message });
        }
        if (err.code === 'LIVENESS_FAILED' || err.code === 'FACE_MISMATCH') {
          blinkAtRef.current = null;
          earHistoryRef.current = [];
          yawHistoryRef.current = [];
          setBlinkDetected(false);
          setHeadTurnDetected(false);
          liveMatchBlinkLockRef.current = false;
        }
        if (err.code === 'FACE_MISMATCH') {
          setLiveFaceMatch({
            matched: false,
            faceId: faceId || '',
            message: err.message,
          });
        }
      } else {
        setErrorMsg(err instanceof Error ? err.message : 'Verification failed.');
      }
    } finally {
      setSubmitting(false);
      if (scheduleAutoUnlock) {
        window.setTimeout(() => {
          autoSubmitLockRef.current = false;
        }, 320);
      }
    }
  }

  const captureEnrollRef = useRef(handleCaptureEnrollmentSample);
  captureEnrollRef.current = handleCaptureEnrollmentSample;
  const verifyAttendRef = useRef(handleVerifyAndMarkAttendance);
  verifyAttendRef.current = handleVerifyAndMarkAttendance;

  // Automatic 3-sample capture & Face ID enrollment during registration (finishes in ~1-3s)
  useEffect(() => {
    if (mode !== 'enroll') return;
    if (!autoCaptureEnabled || !consentAccepted || !cameraReady || !modelsReady || submitting) return;
    if (samples.length >= 3 || autoSubmitLockRef.current) return;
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

    const delayMs = samples.length === 0 ? 110 : 200;
    const t = window.setTimeout(() => {
      void captureEnrollRef.current(true);
    }, delayMs);
    return () => window.clearTimeout(t);
  }, [
    mode,
    autoCaptureEnabled,
    consentAccepted,
    cameraReady,
    modelsReady,
    submitting,
    samples.length,
    analysis,
  ]);

  // Automatic check & capture during attendance verification once framing, liveness, GPS, and PIN are ready
  useEffect(() => {
    if (mode !== 'verify') return;
    if (!autoCaptureEnabled || !cameraReady || !modelsReady || submitting) return;
    if (autoSubmitLockRef.current) return;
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
      if (autoSubmitLockRef.current) return;
      autoSubmitLockRef.current = true;
      void verifyAttendRef.current(true);
    }, 90);
    return () => window.clearTimeout(t);
  }, [
    mode,
    autoCaptureEnabled,
    cameraReady,
    modelsReady,
    submitting,
    livenessRequired,
    blinkDetected,
    verifyPrereqsMet,
    analysis,
  ]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/70 p-3 sm:p-6">
      <div className="w-full max-w-2xl rounded-xl border border-slate-200 bg-white shadow-xl overflow-hidden max-h-[94vh] flex flex-col">
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4 gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <img
              src={OFFICIAL_COLLEGE_LOGO_URL}
              alt="Swarna Bharathi Institute of Science and Technology Official Logo"
              referrerPolicy="no-referrer"
              className="official-logo-hd h-11 w-11 rounded-xl object-contain border border-slate-200 bg-white p-0.5 shadow-xs shrink-0"
            />
            <div className="min-w-0">
              <h3 className="text-base font-semibold text-slate-900">
                {mode === 'enroll'
                  ? 'Create Your Face ID'
                  : mode === 'test'
                    ? 'Check Face ID Match'
                    : 'Live Camera Attendance Verification'}
              </h3>
              <p className="text-xs text-slate-500 mt-0.5">
                {mode === 'enroll'
                  ? 'Swarna Bharathi Institute of Science and Technology · Captures 3 live samples to create your Face ID'
                  : mode === 'test'
                    ? `Checking live face against enrolled Face ID ${faceId || ''} (same strict check used for attendance)`
                    : `${sessionLabel || 'Active Class Session'}${faceId ? ` · Face ID ${faceId}` : ''}`}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-2 text-slate-500 hover:bg-slate-100 hover:text-slate-900"
            aria-label="Close camera modal"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="overflow-y-auto p-5 space-y-4">
          {!consentAccepted ? (
            <div className="space-y-4 rounded-lg border border-slate-200 bg-slate-50 p-4">
              <div className="flex items-start gap-3">
                <ShieldCheck className="h-5 w-5 text-blue-700 shrink-0 mt-0.5" />
                <div className="space-y-2 text-sm text-slate-700">
                  <p className="font-semibold text-slate-900">
                    Informed Biometric Consent & Privacy Notice (SBIT-BIO-2026-v1)
                  </p>
                  <ul className="list-disc pl-5 space-y-1 text-xs leading-relaxed text-slate-600">
                    <li>
                      Your browser extracts a mathematical 128-dimensional facial descriptor locally. Raw
                      photographs are never stored on the server.
                    </li>
                    <li>
                      The descriptor template is encrypted with AES-256-GCM on the server and used strictly
                      for Swarna Bharathi Institute of Science and Technology attendance verification.
                    </li>
                    <li>
                      Biometric templates are never sent back to frontend JavaScript and may be deleted or
                      re-enrolled by you or an administrator at any time.
                    </li>
                  </ul>
                </div>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
                <button
                  type="button"
                  onClick={() => setShowCalibrationHelper(true)}
                  className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-semibold text-blue-800 bg-blue-50 border border-blue-200 rounded-lg hover:bg-blue-100"
                >
                  <SlidersHorizontal className="h-3.5 w-3.5" />
                  Open Face Calibration Helper (15s)
                </button>
                <div className="flex justify-end gap-3">
                  <button
                    type="button"
                    onClick={onClose}
                    className="px-4 py-2 text-sm font-medium text-slate-700 rounded-lg border border-slate-300 hover:bg-slate-100"
                  >
                    Decline
                  </button>
                  <button
                    type="button"
                    onClick={() => setConsentAccepted(true)}
                    className="px-4 py-2 text-sm font-medium text-white bg-slate-900 rounded-lg hover:bg-slate-800"
                  >
                    I Consent & Continue to Camera
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <>
              {mode === 'verify' && securityBlock && (
                <div className="rounded-lg border-2 border-red-400 bg-red-50 px-4 py-3 text-xs text-red-950 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-bold flex items-center gap-1.5 text-red-900">
                      <AlertTriangle className="h-4 w-4 text-red-700 shrink-0" />
                      Attendance Blocked — VPN / Location-Changing App Detected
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

              {mode === 'verify' && (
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
                        ? 'Unavailable / Denied'
                        : !locationRequired
                          ? 'Campus location check optional'
                          : distanceFromCampus !== null && campusLocation
                            ? isOutsideCampus
                              ? `Outside Campus Geofence (${distanceFromCampus}m away; allowed ${campusLocation.radiusMeters}m)`
                              : `In Campus Range (${distanceFromCampus}m <= ${campusLocation.radiusMeters}m)`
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
                      Verification will be blocked by campus geofence (403) unless campus coordinates are updated in Super Admin Settings or you submit a Staff-Assisted request below.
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
                          autoSubmitLockRef.current = false;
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
                {/* Full-frame auto-track perimeter (lights up bright emerald green as soon as face is ready anywhere in view) */}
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
                  <div className="absolute inset-0 flex flex-col items-center justify-center bg-slate-900/80 text-white text-sm gap-2">
                    <RefreshCw className="h-5 w-5 animate-spin" />
                    <span>{modelsReady ? 'Starting camera stream...' : 'Loading local face recognition models...'}</span>
                  </div>
                )}
                {cameraError && (
                  <div className="absolute inset-0 flex items-center justify-center bg-slate-900/90 p-4 text-center text-sm text-red-300">
                    {cameraError}
                  </div>
                )}
              </div>

              {/* Real-time Guidance & Checks Breakdown */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-xs">
                <div className="rounded-lg border border-slate-200 p-3">
                  <div className="text-slate-500">1. Face Detection</div>
                  <div className="font-semibold text-slate-900 mt-1">
                    {analysis
                      ? analysis.faceCount === 1
                        ? '1 Face Detected'
                        : analysis.faceCount === 0
                          ? 'Scanning Anywhere...'
                          : `${analysis.faceCount} Faces (Rejected)`
                      : 'Analyzing...'}
                  </div>
                </div>
                <div className="rounded-lg border border-slate-200 p-3">
                  <div className="text-slate-500">2. Lighting & Tracking</div>
                  <div
                    className={`font-semibold mt-1 ${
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
                <div className="rounded-lg border border-slate-200 p-3">
                  <div className="text-slate-500">
                    {mode === 'enroll' ? '3. Enrollment Samples' : '3. Blink & Liveness'}
                  </div>
                  <div
                    className={`font-semibold mt-1 tabular-nums ${
                      mode !== 'enroll' && livenessRequired && blinkDetected
                        ? 'text-emerald-700'
                        : 'text-slate-900'
                    }`}
                  >
                    {mode === 'enroll'
                      ? `${samples.length} / 3 Samples Captured`
                      : livenessRequired
                        ? blinkDetected
                          ? 'Blink Verified'
                          : 'Blink Once Naturally'
                        : 'Optional'}
                  </div>
                  {mode !== 'enroll' && livenessRequired && (
                    <div className="text-[11px] text-slate-500 mt-0.5 font-mono-tabular">
                      {analysis?.ear != null ? `EAR ${analysis.ear.toFixed(2)} · ` : ''}
                      {blinkDetected
                        ? 'EAR dip confirmed (20s same-face lock)'
                        : 'Awaiting natural blink dip'}
                    </div>
                  )}
                </div>
              </div>

              {mode !== 'enroll' && (
                <div
                  className={`rounded-lg border px-3.5 py-3 text-xs flex items-start gap-2.5 transition-colors ${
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
                        ? 'Comparing live camera face against your enrolled Face ID...'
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
              )}

              {mode === 'verify' && (
                <div className="rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs text-slate-600 space-y-1">
                  <div className="font-semibold text-slate-800">
                    Multi-Stage Biometric Cross-Referencing & Liveness Protocol
                  </div>
                  <p className="leading-relaxed">
                    Attendance captures 3 sharp frontal frames, cross-references both 128-dimensional
                    neural descriptors and 68-point facial bone proportions against your AES-256-GCM
                    encrypted Face ID template, verifies 1:N exclusivity across all students, and confirms
                    Eye Aspect Ratio (EAR) blink liveness.
                  </p>
                </div>
              )}

              {testResult && (
                <div
                  className={`rounded-lg border px-4 py-3 text-xs flex items-start gap-2.5 ${
                    testResult.matched
                      ? 'border-emerald-300 bg-emerald-50 text-emerald-950'
                      : 'border-red-300 bg-red-50 text-red-950'
                  }`}
                >
                  {testResult.matched ? (
                    <CheckCircle2 className="h-4 w-4 text-emerald-700 shrink-0 mt-0.5" />
                  ) : (
                    <AlertTriangle className="h-4 w-4 text-red-700 shrink-0 mt-0.5" />
                  )}
                  <div className="space-y-1">
                    <div className="font-bold">
                      {testResult.matched
                        ? `MATCHED with Face ID ${testResult.faceId}`
                        : `NOT MATCHED with Face ID ${testResult.faceId}`}
                    </div>
                    <p>{testResult.message}</p>
                    <p className="text-[11px] opacity-80 font-mono-tabular">
                      Distance: {testResult.distance.toFixed(3)} · Allowed Limit: {testResult.threshold.toFixed(2)} · Similarity Score: {Math.round(testResult.confidence * 100)}%
                      {testResult.cosineSimilarity !== undefined
                        ? ` · Cosine: ${(testResult.cosineSimilarity * 100).toFixed(1)}%`
                        : ''}
                      {testResult.geometryChecked
                        ? ` · Landmark Geometry: ${testResult.geometryMatched ? 'Verified' : 'Mismatch'}`
                        : ''}
                      {testResult.separationMargin != null
                        ? ` · 1:N Margin: +${testResult.separationMargin.toFixed(3)}`
                        : ''}
                    </p>
                  </div>
                </div>
              )}

              {errorMsg && (
                <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-xs text-red-800 flex items-start gap-2.5">
                  <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                  <div className="space-y-1.5">
                    <p>{errorMsg}</p>
                    {mode === 'verify' &&
                      !securityBlock &&
                      sessionId &&
                      onRequestAssistedFallback &&
                      (errorCode === 'OUTSIDE_GEOFENCE' ||
                        errorCode === 'LOCATION_REQUIRED' ||
                        errorCode === 'LIVENESS_FAILED' ||
                        errorCode === 'FACE_MISMATCH') && (
                        <button
                          type="button"
                          onClick={() =>
                            onRequestAssistedFallback(
                              sessionId,
                              errorMsg,
                              errorCode === 'OUTSIDE_GEOFENCE' || errorCode === 'LOCATION_REQUIRED'
                                ? 'location_bypass'
                                : 'liveness_assisted'
                            )
                          }
                          className="font-semibold text-blue-700 underline hover:text-blue-900"
                        >
                          Submit Staff-Assisted Verification Request Instead
                        </button>
                      )}
                  </div>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-blue-200 bg-blue-50/70 px-3.5 py-2 text-xs">
                <div className="flex items-center gap-2 text-blue-950">
                  <Camera className="h-3.5 w-3.5 text-blue-700 shrink-0" />
                  <span className="font-medium">
                    {!autoCaptureEnabled
                      ? autoCaptureTimedOut
                        ? '20s Auto-Capture window ended — click Restart 20s Auto-Capture or capture manually below.'
                        : 'Auto-Capture paused — use the button below to capture manually.'
                      : mode === 'enroll'
                        ? autoSubmitLockRef.current
                          ? 'Auto-Capture paused after notice — adjust slightly and click Capture Sample to resume.'
                          : submitting
                            ? `Auto-capturing sample ${Math.min(samples.length + 1, 3)}/3 (${autoCaptureSecondsLeft}s left)...`
                            : `Auto-Capture (${autoCaptureSecondsLeft}s) — face anywhere in view to auto-capture 3 samples (${samples.length}/3).`
                        : mode === 'test'
                          ? submitting || checkingLiveMatch
                            ? `Auto-checking live Face ID match (${autoCaptureSecondsLeft}s left)...`
                            : `Auto-Check (${autoCaptureSecondsLeft}s) — blink once naturally to check Face ID.`
                          : submitting
                            ? `Auto-checking & marking attendance (${autoCaptureSecondsLeft}s left)...`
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
                    autoSubmitLockRef.current = false;
                    liveMatchBlinkLockRef.current = false;
                    staticDupCountRef.current = 0;
                    if (next) {
                      setAutoCaptureSecondsLeft(AUTO_CAPTURE_WINDOW_SECONDS);
                      setAutoCaptureTimedOut(false);
                      setErrorMsg(null);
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

              <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                {mode === 'verify' && sessionId && onRequestAssistedFallback && !securityBlock ? (
                  <button
                    type="button"
                    onClick={() =>
                      onRequestAssistedFallback(
                        sessionId,
                        'Camera, lighting, or GPS check could not complete; requesting staff-assisted verification.',
                        'liveness_assisted'
                      )
                    }
                    className="text-xs font-medium text-slate-600 hover:text-slate-900 underline"
                  >
                    Camera/Location issue? Request Staff-Assisted Verification
                  </button>
                ) : mode === 'enroll' ? (
                  <button
                    type="button"
                    onClick={() => setShowCalibrationHelper(true)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-blue-800 bg-blue-50 border border-blue-200 rounded-lg hover:bg-blue-100"
                  >
                    <SlidersHorizontal className="h-3.5 w-3.5" />
                    Face Calibration Helper (15s)
                  </button>
                ) : (
                  <span />
                )}

                <div className="flex items-center gap-2.5">
                  <button
                    type="button"
                    onClick={onClose}
                    className="px-4 py-2 text-sm font-medium text-slate-700 border border-slate-300 rounded-lg hover:bg-slate-50"
                  >
                    {mode === 'test' ? 'Done' : 'Cancel'}
                  </button>
                  {mode === 'enroll' ? (
                    <button
                      type="button"
                      disabled={!cameraReady || !modelsReady || submitting}
                      onClick={() => void handleCaptureEnrollmentSample(false)}
                      className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-50"
                    >
                      <Camera className="h-4 w-4" />
                      {submitting
                        ? 'Creating Face ID...'
                        : samples.length === 2
                          ? 'Capture Final Sample (3/3) & Create Face ID'
                          : `Capture Sample (${samples.length + 1}/3)`}
                    </button>
                  ) : mode === 'test' ? (
                    <button
                      type="button"
                      disabled={!cameraReady || !modelsReady || submitting}
                      onClick={handleTestFaceIdMatch}
                      className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-50"
                    >
                      <ShieldCheck className="h-4 w-4" />
                      {submitting ? 'Checking Face ID...' : 'Check Face Match Now'}
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={!cameraReady || !modelsReady || submitting || Boolean(securityBlock)}
                      onClick={() => {
                        autoSubmitLockRef.current = true;
                        void handleVerifyAndMarkAttendance();
                      }}
                      className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800 disabled:opacity-50"
                    >
                      <CheckCircle2 className="h-4 w-4" />
                      {submitting ? 'Verifying Face ID...' : 'Verify Face & Mark Present'}
                    </button>
                  )}
                </div>
              </div>
            </>
          )}
        </div>
      </div>

      {showCalibrationHelper && (
        <FaceCalibrationModal
          proceedLabel="Resume Face Registration"
          onClose={() => {
            setShowCalibrationHelper(false);
            setAutoCaptureSecondsLeft(AUTO_CAPTURE_WINDOW_SECONDS);
            setAutoCaptureTimedOut(false);
            autoSubmitLockRef.current = false;
          }}
          onProceedToRegister={() => {
            setShowCalibrationHelper(false);
            setConsentAccepted(true);
            setAutoCaptureSecondsLeft(AUTO_CAPTURE_WINDOW_SECONDS);
            setAutoCaptureTimedOut(false);
            setAutoCaptureEnabled(true);
            autoSubmitLockRef.current = false;
          }}
        />
      )}
    </div>
  );
};
