import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Eye,
  Gauge,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  Sun,
  UserCheck,
  X,
} from 'lucide-react';
import {
  analyzeVideoFrame,
  computeFaceCalibrationStatus,
  ensureFaceModelsLoaded,
  evaluateBlinkInHistory,
  FrameAnalysisResult,
  resetFaceLivenessStream,
} from '../lib/faceEngine';
import { FaceLivenessHeatmapOverlay } from './FaceLivenessHeatmapOverlay';
import { OFFICIAL_COLLEGE_LOGO_URL } from '../lib/branding';

interface FaceCalibrationModalProps {
  onClose: () => void;
  onProceedToRegister?: () => void;
  proceedLabel?: string;
}

const CALIBRATION_WINDOW_SECONDS = 15;

export const FaceCalibrationModal: React.FC<FaceCalibrationModalProps> = ({
  onClose,
  onProceedToRegister,
  proceedLabel = 'Proceed to Face Registration',
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const loopTimerRef = useRef<number | null>(null);
  const earHistoryRef = useRef<number[]>([]);
  const missedStreakRef = useRef(0);

  const [modelsReady, setModelsReady] = useState(false);
  const [cameraReady, setCameraReady] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [analysis, setAnalysis] = useState<FrameAnalysisResult | null>(null);
  const [blinkDetected, setBlinkDetected] = useState(false);

  const [secondsLeft, setSecondsLeft] = useState(CALIBRATION_WINDOW_SECONDS);
  const [windowTimedOut, setWindowTimedOut] = useState(false);
  const [bestConfidence, setBestConfidence] = useState(0);
  const [calibratedReadyReached, setCalibratedReadyReached] = useState(false);

  useEffect(() => {
    let cancelled = false;

    async function initCamera() {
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

    void initCamera();

    return () => {
      cancelled = true;
      resetFaceLivenessStream();
      if (loopTimerRef.current) {
        window.clearTimeout(loopTimerRef.current);
        loopTimerRef.current = null;
      }
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
      }
    };
  }, []);

  // Tight non-overlapping Web Worker analysis loop (~15-20 fps)
  useEffect(() => {
    if (!cameraReady || !modelsReady) return;
    let cancelled = false;

    const tick = async () => {
      if (cancelled) return;
      if (videoRef.current && videoRef.current.readyState >= 2) {
        try {
          const res = await analyzeVideoFrame(videoRef.current, false);
          if (cancelled) return;
          setAnalysis(res);

          if (res.faceCount === 1) {
            missedStreakRef.current = 0;
            if (res.ear !== null) {
              const blinkEval = evaluateBlinkInHistory(earHistoryRef.current, res.ear);
              earHistoryRef.current = blinkEval.history;
              if (blinkEval.blinkDetected) {
                setBlinkDetected(true);
              }
            }
          } else {
            missedStreakRef.current += 1;
            if (missedStreakRef.current >= 8 || res.faceCount > 1) {
              earHistoryRef.current = [];
              setBlinkDetected(false);
            }
          }
        } catch {
          // Ignore transient frame read issues
        }
      }
      if (!cancelled) {
        loopTimerRef.current = window.setTimeout(() => {
          void tick();
        }, 32);
      }
    };

    loopTimerRef.current = window.setTimeout(() => {
      void tick();
    }, 20);

    return () => {
      cancelled = true;
      if (loopTimerRef.current) {
        window.clearTimeout(loopTimerRef.current);
        loopTimerRef.current = null;
      }
    };
  }, [cameraReady, modelsReady]);

  const calibration = useMemo(
    () => computeFaceCalibrationStatus(analysis, blinkDetected),
    [analysis, blinkDetected]
  );

  useEffect(() => {
    if (calibration.confidenceScore > bestConfidence) {
      setBestConfidence(calibration.confidenceScore);
    }
    if (calibration.isReady) {
      setCalibratedReadyReached(true);
    }
  }, [calibration.confidenceScore, calibration.isReady, bestConfidence]);

  // 15-second guided calibration countdown window
  useEffect(() => {
    if (!cameraReady || !modelsReady || cameraError || windowTimedOut) return;
    const timer = window.setInterval(() => {
      setSecondsLeft((prev) => {
        if (prev <= 1) {
          setWindowTimedOut(true);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [cameraReady, modelsReady, cameraError, windowTimedOut]);

  function handleRestartCalibration() {
    earHistoryRef.current = [];
    missedStreakRef.current = 0;
    setBlinkDetected(false);
    setBestConfidence(0);
    setCalibratedReadyReached(false);
    setSecondsLeft(CALIBRATION_WINDOW_SECONDS);
    setWindowTimedOut(false);
  }

  const windowProgressPct = Math.round(
    ((CALIBRATION_WINDOW_SECONDS - secondsLeft) / CALIBRATION_WINDOW_SECONDS) * 100
  );

  const meterColorClass =
    calibration.confidenceScore >= 80
      ? 'bg-emerald-500'
      : calibration.confidenceScore >= 55
        ? 'bg-amber-500'
        : 'bg-red-500';

  const bannerStyleClass = calibration.isReady
    ? 'border-emerald-300 bg-emerald-50 text-emerald-950'
    : calibration.confidenceScore >= 55
      ? 'border-amber-300 bg-amber-50 text-amber-950'
      : 'border-slate-200 bg-slate-50 text-slate-800';

  const stepIcon = (id: 'detection' | 'position' | 'lighting' | 'pose') => {
    switch (id) {
      case 'detection':
        return UserCheck;
      case 'position':
        return SlidersHorizontal;
      case 'lighting':
        return Sun;
      case 'pose':
        return Eye;
    }
  };

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-950/75 p-3 sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-labelledby="face-calibration-title"
    >
      <div className="w-full max-w-2xl rounded-xl border border-slate-200 bg-white shadow-2xl overflow-hidden max-h-[94vh] flex flex-col">
        {/* Modal Header */}
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4 gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <img
              src={OFFICIAL_COLLEGE_LOGO_URL}
              alt="Swarna Bharathi Institute of Science and Technology Official Logo"
              referrerPolicy="no-referrer"
              className="official-logo-hd h-11 w-11 rounded-xl object-contain border border-slate-200 bg-white p-0.5 shadow-xs shrink-0"
            />
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h3 id="face-calibration-title" className="text-base font-semibold text-slate-900">
                  Face Calibration Helper (15s Window)
                </h3>
                <span
                  className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-semibold font-mono-tabular ${
                    windowTimedOut
                      ? 'bg-slate-100 text-slate-700'
                      : calibration.isReady
                        ? 'bg-emerald-100 text-emerald-800'
                        : 'bg-blue-100 text-blue-800'
                  }`}
                >
                  {windowTimedOut ? '15s Check Complete' : `${secondsLeft}s Remaining`}
                </span>
              </div>
              <p className="text-xs text-slate-500 mt-0.5">
                Position your face with clear lighting before capturing 3 biometric samples.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-2 text-slate-500 hover:bg-slate-100 hover:text-slate-900 shrink-0"
            aria-label="Close face calibration helper"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Modal Body */}
        <div className="overflow-y-auto p-5 space-y-4">
          {/* Real-Time Confidence Meter + 15-Second Progress */}
          <div className="rounded-xl border border-slate-200 bg-slate-50/90 p-3.5 space-y-2.5">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 text-xs font-semibold text-slate-800">
                <Gauge className="h-4 w-4 text-blue-700 shrink-0" />
                <span>Real-Time Calibration Confidence Meter</span>
              </div>
              <div className="flex items-center gap-2">
                {bestConfidence > 0 && (
                  <span className="text-[11px] font-mono-tabular text-slate-500">
                    Peak: {bestConfidence}%
                  </span>
                )}
                <span
                  className={`text-sm font-bold font-mono-tabular ${
                    calibration.confidenceScore >= 80
                      ? 'text-emerald-700'
                      : calibration.confidenceScore >= 55
                        ? 'text-amber-700'
                        : 'text-red-700'
                  }`}
                >
                  {calibration.confidenceScore}%
                </span>
              </div>
            </div>

            <div className="h-3 w-full rounded-full bg-slate-200 overflow-hidden">
              <div
                className={`h-full rounded-full transition-all duration-150 ${meterColorClass}`}
                style={{ width: `${calibration.confidenceScore}%` }}
              />
            </div>

            <div className="flex items-center justify-between text-[11px] text-slate-500">
              <span>0% Poor</span>
              <span>55% Adjusting</span>
              <span className="font-semibold text-emerald-700">80%+ Optimal for Registration</span>
            </div>

            {/* 15s Window Timer Bar */}
            <div className="pt-1 border-t border-slate-200/80 flex items-center gap-3 text-[11px]">
              <span className="font-medium text-slate-600 shrink-0">
                15s Calibration Window:
              </span>
              <div className="flex-1 h-1.5 rounded-full bg-slate-200 overflow-hidden">
                <div
                  className="h-full bg-blue-600 transition-all duration-500"
                  style={{ width: `${windowProgressPct}%` }}
                />
              </div>
              <span className="font-mono-tabular font-semibold text-slate-700 shrink-0">
                {windowTimedOut ? '0s' : `${secondsLeft}s`}
              </span>
            </div>
          </div>

          {/* Live Coaching Instruction Banner */}
          <div className={`rounded-lg border px-4 py-3 text-xs flex items-start gap-2.5 ${bannerStyleClass}`}>
            {calibration.isReady ? (
              <CheckCircle2 className="h-4 w-4 text-emerald-700 shrink-0 mt-0.5" />
            ) : (
              <AlertTriangle
                className={`h-4 w-4 shrink-0 mt-0.5 ${
                  calibration.confidenceScore >= 55 ? 'text-amber-700' : 'text-slate-600'
                }`}
              />
            )}
            <div className="space-y-0.5 min-w-0">
              <div className="font-bold text-slate-900">{calibration.headline}</div>
              <p className="leading-relaxed">{calibration.instruction}</p>
            </div>
          </div>

          {/* Live Video Preview with Auto-Tracking Overlay */}
          <div
            className={`relative aspect-video w-full overflow-hidden rounded-lg bg-slate-900 border-2 transition-colors ${
              calibration.isReady ? 'border-emerald-400 shadow-[0_0_0_2px_rgba(52,211,153,0.3)]' : 'border-slate-200'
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
                calibration.isReady ? 'border-emerald-400/90' : 'border-white/30 border-dashed'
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
                <span>
                  {modelsReady
                    ? 'Starting camera for face calibration...'
                    : 'Loading face calibration detector...'}
                </span>
              </div>
            )}
            {cameraError && (
              <div className="absolute inset-0 flex items-center justify-center bg-slate-900/90 p-4 text-center text-sm text-red-300">
                {cameraError}
              </div>
            )}
          </div>

          {/* 4 Live Diagnostic Checklist Cards */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5 text-xs">
            {calibration.steps.map((step) => {
              const Icon = stepIcon(step.id);
              return (
                <div
                  key={step.id}
                  className={`rounded-lg border p-3 transition-colors ${
                    step.passed
                      ? 'border-emerald-200 bg-emerald-50/60'
                      : 'border-slate-200 bg-white'
                  }`}
                >
                  <div className="flex items-center justify-between gap-1 text-slate-500">
                    <span className="flex items-center gap-1.5 font-medium">
                      <Icon className="h-3.5 w-3.5" />
                      {step.label}
                    </span>
                    {step.passed ? (
                      <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600 shrink-0" />
                    ) : (
                      <span className="h-2 w-2 rounded-full bg-amber-400 shrink-0" />
                    )}
                  </div>
                  <div
                    className={`mt-1.5 font-semibold leading-snug ${
                      step.passed ? 'text-emerald-800' : 'text-slate-800'
                    }`}
                  >
                    {step.detail}
                  </div>
                </div>
              );
            })}
          </div>

          {windowTimedOut && !calibratedReadyReached && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-2.5 text-xs text-amber-950 flex flex-wrap items-center justify-between gap-2">
              <span>
                15-second calibration window finished. Adjust lighting or face angle and click{' '}
                <strong>Restart 15s Check</strong> to re-test before capturing your Face ID.
              </span>
              <button
                type="button"
                onClick={handleRestartCalibration}
                className="px-3 py-1 rounded border border-amber-300 bg-white font-semibold text-amber-900 hover:bg-amber-100"
              >
                Restart 15s Check
              </button>
            </div>
          )}

          {/* Footer Actions */}
          <div className="flex flex-wrap items-center justify-between gap-3 pt-1 border-t border-slate-200">
            <button
              type="button"
              onClick={handleRestartCalibration}
              disabled={!cameraReady || !modelsReady}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 border border-slate-300 rounded-lg hover:bg-slate-50 disabled:opacity-50"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Restart 15s Calibration
            </button>

            <div className="flex items-center gap-2.5">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 text-sm font-medium text-slate-700 border border-slate-300 rounded-lg hover:bg-slate-50"
              >
                Close
              </button>
              {onProceedToRegister && (
                <button
                  type="button"
                  onClick={onProceedToRegister}
                  className={`inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white rounded-lg transition-colors ${
                    calibration.isReady || calibratedReadyReached
                      ? 'bg-emerald-700 hover:bg-emerald-800'
                      : 'bg-slate-900 hover:bg-slate-800'
                  }`}
                >
                  <Sparkles className="h-4 w-4" />
                  <span>{proceedLabel}</span>
                  <ArrowRight className="h-4 w-4" />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
