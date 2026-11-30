import type * as faceapiType from '@vladmandic/face-api';
import {
  Canvas2DContextLike,
  computeFaceCalibrationStatus,
  computeLandmarkGeometry,
  evaluateBlinkInHistory,
  FaceCalibrationStatus,
  FaceCalibrationStep,
  FaceHeatmapAnalysis,
  FrameAnalysisResult,
  LivenessStreamState,
  runFaceDetectionPipeline,
} from './faceAnalysisCore';

export type { FaceCalibrationStatus, FaceCalibrationStep, FaceHeatmapAnalysis, FrameAnalysisResult };
export { computeFaceCalibrationStatus, computeLandmarkGeometry, evaluateBlinkInHistory };

interface PendingWorkerRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

let workerInstance: Worker | null = null;
let workerDisabled = false;
let workerModelsPromise: Promise<void> | null = null;
let workerReqSeq = 0;
const pendingRequests = new Map<number, PendingWorkerRequest>();

// Main-thread fallback state (only initialized if Web Worker / OffscreenCanvas is unavailable)
let fallbackFaceApi: typeof faceapiType | null = null;
let fallbackModelsLoaded = false;
let fallbackModelsLoadingPromise: Promise<void> | null = null;
let fallbackSsdLoaded = false;
let fallbackSsdLoadingPromise: Promise<void> | null = null;
let fallbackQualityCanvas: HTMLCanvasElement | null = null;
const fallbackLivenessState = new LivenessStreamState();

function canUseFaceWorker(): boolean {
  return (
    !workerDisabled &&
    typeof window !== 'undefined' &&
    typeof Worker !== 'undefined' &&
    typeof OffscreenCanvas !== 'undefined' &&
    typeof createImageBitmap === 'function'
  );
}

function rejectAllPendingWorkerRequests(reason: string): void {
  for (const [, pending] of pendingRequests) {
    pending.reject(new Error(reason));
  }
  pendingRequests.clear();
}

function disableFaceWorker(reason: string): void {
  workerDisabled = true;
  workerModelsPromise = null;
  if (workerInstance) {
    try {
      workerInstance.terminate();
    } catch {
      // Ignore terminate errors
    }
    workerInstance = null;
  }
  rejectAllPendingWorkerRequests(reason);
}

function getOrCreateWorker(): Worker {
  if (workerInstance) return workerInstance;
  const worker = new Worker(new URL('../workers/faceDetection.worker.ts', import.meta.url), {
    type: 'module',
  });
  worker.onmessage = (event: MessageEvent<{ id: number; ok: boolean; result?: unknown; error?: string }>) => {
    const data = event.data;
    if (!data || typeof data.id !== 'number') return;
    const pending = pendingRequests.get(data.id);
    if (!pending) return;
    pendingRequests.delete(data.id);
    if (data.ok) {
      pending.resolve(data.result);
    } else {
      pending.reject(new Error(data.error || 'Face worker processing failed'));
    }
  };
  worker.onerror = (err) => {
    disableFaceWorker(err.message || 'Face detection worker crashed');
  };
  worker.onmessageerror = () => {
    disableFaceWorker('Face detection worker message error');
  };
  workerInstance = worker;
  return worker;
}

function callFaceWorker<T>(
  payload: Record<string, unknown>,
  transfer: Transferable[] = []
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    try {
      const worker = getOrCreateWorker();
      const id = ++workerReqSeq;
      pendingRequests.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      worker.postMessage({ ...payload, id }, transfer);
    } catch (err) {
      reject(err instanceof Error ? err : new Error('Failed to post message to face worker'));
    }
  });
}

async function getFallbackFaceApi(): Promise<typeof faceapiType> {
  if (!fallbackFaceApi) {
    fallbackFaceApi = await import('@vladmandic/face-api');
  }
  return fallbackFaceApi;
}

async function ensureFallbackSsdModelLoaded(): Promise<void> {
  if (fallbackSsdLoaded) return;
  if (!fallbackSsdLoadingPromise) {
    fallbackSsdLoadingPromise = (async () => {
      const faceapi = await getFallbackFaceApi();
      await faceapi.nets.ssdMobilenetv1.loadFromUri('/models');
      fallbackSsdLoaded = true;
    })().catch((err) => {
      fallbackSsdLoadingPromise = null;
      throw err;
    });
  }
  return fallbackSsdLoadingPromise;
}

async function ensureFallbackModelsLoaded(): Promise<void> {
  if (fallbackModelsLoaded) return;
  if (!fallbackModelsLoadingPromise) {
    fallbackModelsLoadingPromise = (async () => {
      const faceapi = await getFallbackFaceApi();
      await Promise.all([
        faceapi.nets.tinyFaceDetector.loadFromUri('/models'),
        faceapi.nets.faceLandmark68Net.loadFromUri('/models'),
        faceapi.nets.faceRecognitionNet.loadFromUri('/models'),
      ]);
      fallbackModelsLoaded = true;
      void ensureFallbackSsdModelLoaded().catch(() => {});
    })().catch((err) => {
      fallbackModelsLoadingPromise = null;
      throw err;
    });
  }
  return fallbackModelsLoadingPromise;
}

function getFallbackQualityCtx(): Canvas2DContextLike | null {
  if (typeof document === 'undefined') return null;
  if (!fallbackQualityCanvas) {
    fallbackQualityCanvas = document.createElement('canvas');
    fallbackQualityCanvas.width = 160;
    fallbackQualityCanvas.height = 120;
  }
  return fallbackQualityCanvas.getContext('2d', {
    willReadFrequently: true,
  }) as unknown as Canvas2DContextLike | null;
}

export async function ensureFaceModelsLoaded(): Promise<void> {
  if (canUseFaceWorker()) {
    if (!workerModelsPromise) {
      const modelsBaseUrl = `${window.location.origin}/models`;
      workerModelsPromise = callFaceWorker<void>({
        type: 'init',
        modelsBaseUrl,
      }).catch(async () => {
        disableFaceWorker('Worker model initialization failed; falling back to main thread');
        await ensureFallbackModelsLoaded();
      });
    }
    return workerModelsPromise;
  }
  return ensureFallbackModelsLoaded();
}

export function resetFaceLivenessStream(): void {
  fallbackLivenessState.reset();
  if (workerInstance && !workerDisabled) {
    const id = ++workerReqSeq;
    try {
      workerInstance.postMessage({ id, type: 'resetLiveness' });
    } catch {
      // Ignore worker post errors on teardown
    }
  }
}

export function computeNormalizedFaceDistance(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return Infinity;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  normA = Math.sqrt(normA);
  normB = Math.sqrt(normB);
  if (normA === 0 || normB === 0) return Infinity;
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    const d = a[i] / normA - b[i] / normB;
    sum += d * d;
  }
  return Math.sqrt(sum);
}

export function isValidFeatureVector(vec: number[] | null | undefined): vec is number[] {
  if (!Array.isArray(vec) || vec.length !== 128) return false;
  let normSq = 0;
  for (let i = 0; i < vec.length; i++) {
    if (!Number.isFinite(vec[i])) return false;
    normSq += vec[i] * vec[i];
  }
  return normSq >= 0.25;
}

export function computeCosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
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

export async function analyzeVideoFrame(
  video: HTMLVideoElement,
  withDescriptor = false
): Promise<FrameAnalysisResult> {
  await ensureFaceModelsLoaded();

  const vw = video.videoWidth || 640;
  const vh = video.videoHeight || 480;

  if (canUseFaceWorker()) {
    try {
      const bitmap = await createImageBitmap(video);
      try {
        return await callFaceWorker<FrameAnalysisResult>(
          {
            type: 'analyze',
            bitmap,
            width: vw,
            height: vh,
            withDescriptor,
          },
          [bitmap]
        );
      } catch (workerErr) {
        // Ensure bitmap is closed if transfer never happened
        try {
          bitmap.close();
        } catch {
          // Ignore if already transferred
        }
        disableFaceWorker(
          workerErr instanceof Error ? workerErr.message : 'Worker analysis failed'
        );
      }
    } catch {
      // If createImageBitmap fails on this video element, fall back cleanly below
      disableFaceWorker('createImageBitmap unavailable for video element');
    }
  }

  await ensureFallbackModelsLoaded();
  const faceapi = await getFallbackFaceApi();
  return runFaceDetectionPipeline({
    faceapi,
    surface: video,
    vw,
    vh,
    qualityCtx: getFallbackQualityCtx(),
    livenessState: fallbackLivenessState,
    withDescriptor,
    ensureSsdModelLoaded: ensureFallbackSsdModelLoaded,
  });
}
