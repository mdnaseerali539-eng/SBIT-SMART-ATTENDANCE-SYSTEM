import * as faceapi from '@vladmandic/face-api';
import {
  Canvas2DContextLike,
  LivenessStreamState,
  runFaceDetectionPipeline,
} from '../lib/faceAnalysisCore';

interface WorkerScopeLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null;
}

type WorkerRequest =
  | { id: number; type: 'init'; modelsBaseUrl: string }
  | {
      id: number;
      type: 'analyze';
      bitmap?: ImageBitmap;
      imageData?: ImageData;
      width: number;
      height: number;
      withDescriptor: boolean;
    }
  | { id: number; type: 'resetLiveness' };

const workerSelf = globalThis as unknown as WorkerScopeLike;

let envConfigured = false;
let modelsBaseUrl = '/models';
let modelsLoaded = false;
let modelsLoadingPromise: Promise<void> | null = null;
let ssdLoaded = false;
let ssdLoadingPromise: Promise<void> | null = null;

let frameCanvas: OffscreenCanvas | null = null;
let frameCtx: OffscreenCanvasRenderingContext2D | null = null;
let qualityCanvas: OffscreenCanvas | null = null;
let qualityCtx: OffscreenCanvasRenderingContext2D | null = null;

const livenessState = new LivenessStreamState();

function configureWorkerFaceApiEnv(): void {
  if (envConfigured) return;
  if (typeof OffscreenCanvas === 'undefined') {
    throw new Error('OffscreenCanvas is not available in this Web Worker');
  }

  const OffscreenCtxCtor =
    typeof OffscreenCanvasRenderingContext2D !== 'undefined'
      ? OffscreenCanvasRenderingContext2D
      : (class {} as unknown as typeof CanvasRenderingContext2D);

  faceapi.env.setEnv({
    Canvas: OffscreenCanvas as unknown as typeof HTMLCanvasElement,
    CanvasRenderingContext2D: OffscreenCtxCtor as unknown as typeof CanvasRenderingContext2D,
    Image: (typeof ImageBitmap !== 'undefined'
      ? ImageBitmap
      : class {}) as unknown as typeof HTMLImageElement,
    ImageData: globalThis.ImageData,
    Video: (class {}) as unknown as typeof HTMLVideoElement,
    createCanvasElement: () => new OffscreenCanvas(1, 1) as unknown as HTMLCanvasElement,
    createImageElement: () => {
      throw new Error('HTMLImageElement is not supported inside face worker');
    },
    createVideoElement: () => {
      throw new Error('HTMLVideoElement is not supported inside face worker');
    },
    fetch: globalThis.fetch.bind(globalThis),
    readFile: () => {
      throw new Error('readFile is not supported inside browser worker');
    },
  });

  envConfigured = true;
}

async function ensureWorkerBackendReady(): Promise<void> {
  const tf = (
    faceapi as unknown as {
      tf?: {
        ready: () => Promise<void>;
        getBackend: () => string;
        setBackend: (name: string) => Promise<boolean>;
      };
    }
  ).tf;

  if (!tf) return;

  try {
    const probe = new OffscreenCanvas(1, 1);
    const hasWebGL = Boolean(probe.getContext('webgl2') || probe.getContext('webgl'));
    if (hasWebGL) {
      const switched = await tf.setBackend('webgl').catch(() => false);
      if (!switched) {
        await tf.setBackend('cpu');
      }
    } else {
      await tf.setBackend('cpu');
    }
    await tf.ready();
  } catch {
    try {
      await tf.setBackend('cpu');
      await tf.ready();
    } catch {
      // Let TFJS use whatever default backend is active
    }
  }
}

async function ensureWorkerSsdLoaded(): Promise<void> {
  if (ssdLoaded) return;
  if (!ssdLoadingPromise) {
    ssdLoadingPromise = faceapi.nets.ssdMobilenetv1
      .loadFromUri(modelsBaseUrl)
      .then(() => {
        ssdLoaded = true;
      })
      .catch((err) => {
        ssdLoadingPromise = null;
        throw err;
      });
  }
  return ssdLoadingPromise;
}

async function ensureWorkerModelsLoaded(baseUrl?: string): Promise<void> {
  if (baseUrl) modelsBaseUrl = baseUrl;
  if (modelsLoaded) return;
  if (!modelsLoadingPromise) {
    modelsLoadingPromise = (async () => {
      configureWorkerFaceApiEnv();
      await ensureWorkerBackendReady();
      await Promise.all([
        faceapi.nets.tinyFaceDetector.loadFromUri(modelsBaseUrl),
        faceapi.nets.faceLandmark68Net.loadFromUri(modelsBaseUrl),
        faceapi.nets.faceRecognitionNet.loadFromUri(modelsBaseUrl),
      ]);
      modelsLoaded = true;
      void ensureWorkerSsdLoaded().catch(() => {});
    })().catch((err) => {
      modelsLoadingPromise = null;
      throw err;
    });
  }
  return modelsLoadingPromise;
}

function getFrameSurface(width: number, height: number): {
  canvas: OffscreenCanvas;
  ctx: OffscreenCanvasRenderingContext2D;
} {
  const rawW = Math.max(1, Math.round(width));
  const rawH = Math.max(1, Math.round(height));
  const maxDim = Math.max(rawW, rawH);
  const scale = maxDim > 640 ? 640 / maxDim : 1;
  const w = Math.max(1, Math.round(rawW * scale));
  const h = Math.max(1, Math.round(rawH * scale));
  if (!frameCanvas) {
    frameCanvas = new OffscreenCanvas(w, h);
    frameCtx = frameCanvas.getContext('2d', { willReadFrequently: true });
  } else if (frameCanvas.width !== w || frameCanvas.height !== h) {
    frameCanvas.width = w;
    frameCanvas.height = h;
    frameCtx = frameCanvas.getContext('2d', { willReadFrequently: true });
  }
  if (!frameCtx) {
    throw new Error('Unable to acquire 2D context for worker OffscreenCanvas');
  }
  return { canvas: frameCanvas, ctx: frameCtx };
}

function getQualityContext(): Canvas2DContextLike | null {
  if (!qualityCanvas) {
    qualityCanvas = new OffscreenCanvas(160, 120);
    qualityCtx = qualityCanvas.getContext('2d', { willReadFrequently: true });
  }
  return qualityCtx as unknown as Canvas2DContextLike | null;
}

workerSelf.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const msg = event.data;
  if (!msg) return;

  try {
    if (msg.type === 'init') {
      await ensureWorkerModelsLoaded(msg.modelsBaseUrl);
      workerSelf.postMessage({ id: msg.id, ok: true });
      return;
    }

    if (msg.type === 'resetLiveness') {
      livenessState.reset();
      workerSelf.postMessage({ id: msg.id, ok: true });
      return;
    }

    if (msg.type === 'analyze') {
      try {
        await ensureWorkerModelsLoaded();
        const { canvas, ctx } = getFrameSurface(msg.width, msg.height);

        if (msg.bitmap) {
          ctx.drawImage(msg.bitmap, 0, 0, canvas.width, canvas.height);
        } else if (msg.imageData) {
          ctx.putImageData(msg.imageData, 0, 0);
        } else {
          throw new Error('Missing frame bitmap or imageData');
        }

        const result = await runFaceDetectionPipeline({
          faceapi,
          surface: canvas as unknown as CanvasImageSource,
          vw: canvas.width,
          vh: canvas.height,
          qualityCtx: getQualityContext(),
          livenessState,
          withDescriptor: msg.withDescriptor,
          ensureSsdModelLoaded: ensureWorkerSsdLoaded,
        });

        workerSelf.postMessage({ id: msg.id, ok: true, result });
      } finally {
        if (msg.bitmap) {
          try {
            msg.bitmap.close();
          } catch {
            // Ignore already-closed bitmap
          }
        }
      }
    }
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Face worker error';
    workerSelf.postMessage({ id: msg.id, ok: false, error: message });
  }
};
