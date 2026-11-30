import type * as faceapiType from '@vladmandic/face-api';

export interface FaceHeatmapAnalysis {
  gridCols: number;
  gridRows: number;
  cells: number[]; // 0..1 per-cell live surface + motion liveness energy
  textureScore: number; // 0..1 natural skin/contour gradient richness
  moireRiskScore: number; // 0..1 screen pixel-grid / alternating scanline risk
  glareRatio: number; // 0..1 clipped specular highlight ratio
  motionParallaxScore: number; // 0..1 non-rigid facial micro-motion vs static photo
  antiSpoofPassed: boolean;
  spoofStatus:
    | 'live_skin_verified'
    | 'low_motion_photo_risk'
    | 'screen_glare_or_moire_risk'
    | 'analyzing';
  spoofReason: string;
}

export interface FrameAnalysisResult {
  faceCount: number;
  brightness: number; // 0..255
  sharpnessScore?: number;
  lightingOk: boolean;
  centeringOk: boolean;
  sizeOk: boolean;
  poseOk: boolean;
  guidanceMessage: string;
  ear: number | null; // Eye Aspect Ratio for blink detection
  yawRatio: number | null; // Nose-to-eye horizontal ratio for head turn
  descriptor: number[] | null;
  landmarkGeometry: number[] | null; // 12D normalized craniofacial anthropometric signature
  box: { x: number; y: number; width: number; height: number } | null;
  boxNorm?: { x: number; y: number; width: number; height: number } | null; // Normalized 0..1 video space
  boxCenter: { x: number; y: number } | null; // Normalized 0..1 center for anti-swap jump detection
  landmarkPoints?: Array<{ x: number; y: number }> | null; // 68 normalized 0..1 coordinates
  livenessHeatmap?: FaceHeatmapAnalysis | null;
}

export class LivenessStreamState {
  prevFaceCellMeans: Float32Array | null = null;
  staticFrameStreak = 0;
  missedTinyStreak = 0;

  resetHeatmapMotion(): void {
    this.prevFaceCellMeans = null;
    this.staticFrameStreak = 0;
  }

  reset(): void {
    this.prevFaceCellMeans = null;
    this.staticFrameStreak = 0;
    this.missedTinyStreak = 0;
  }
}

export function evaluateBlinkInHistory(
  prevHistory: number[],
  currentEar: number
): { history: number[]; blinkDetected: boolean } {
  const safeEar = Number.isFinite(currentEar) ? Math.max(0.05, Math.min(0.65, currentEar)) : 0.3;
  const history = [...prevHistory, safeEar];
  if (history.length > 35) {
    history.shift();
  }

  if (history.length < 2) {
    return { history, blinkDetected: false };
  }

  const sorted = [...history].sort((a, b) => a - b);
  const topSliceStart = Math.max(0, Math.floor(sorted.length * 0.6));
  const openSamples = sorted.slice(topSliceStart);
  const openBaseline =
    openSamples.reduce((sum, v) => sum + v, 0) / Math.max(1, openSamples.length);

  const minEar = sorted[0];
  const prevEar = history[history.length - 2];
  const dropFromBaseline = openBaseline - minEar;
  const relDrop = openBaseline > 0.05 ? dropFromBaseline / openBaseline : 0;
  const stepDrop = prevEar - safeEar;

  const blinkDetected =
    (history.length >= 3 &&
      openBaseline >= 0.22 &&
      dropFromBaseline >= 0.023 &&
      relDrop >= 0.082) ||
    stepDrop >= 0.026 ||
    (minEar < 0.225 && openBaseline >= 0.235);

  return { history, blinkDetected };
}

export interface Canvas2DContextLike {
  drawImage(
    image: CanvasImageSource,
    dx: number,
    dy: number,
    dw: number,
    dh: number
  ): void;
  getImageData(sx: number, sy: number, sw: number, sh: number): ImageData;
}

function dist(a: { x: number; y: number }, b: { x: number; y: number }): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function avgY(points: faceapiType.Point[]): number {
  if (points.length === 0) return 0;
  return points.reduce((sum, p) => sum + p.y, 0) / points.length;
}

function avgX(points: faceapiType.Point[]): number {
  if (points.length === 0) return 0;
  return points.reduce((sum, p) => sum + p.x, 0) / points.length;
}

function computeEyeAspectRatio(eye: faceapiType.Point[]): number {
  if (eye.length < 6) return 0.3;
  const v1 = dist(eye[1], eye[5]);
  const v2 = dist(eye[2], eye[4]);
  const h = dist(eye[0], eye[3]);
  if (h === 0) return 0.3;
  return (v1 + v2) / (2.0 * h);
}

/**
 * Extracts a 12-dimensional rotation- and scale-invariant anthropometric facial geometry
 * vector normalized by inter-ocular distance from the 68 facial landmarks.
 */
export function computeLandmarkGeometry(landmarks: faceapiType.FaceLandmarks68): number[] | null {
  const leftEye = landmarks.getLeftEye();
  const rightEye = landmarks.getRightEye();
  const nose = landmarks.getNose();
  const mouth = landmarks.getMouth();
  const jaw = landmarks.getJawOutline();
  const leftBrow = landmarks.getLeftEyeBrow();
  const rightBrow = landmarks.getRightEyeBrow();

  if (
    leftEye.length < 6 ||
    rightEye.length < 6 ||
    nose.length < 9 ||
    mouth.length < 12 ||
    jaw.length < 17 ||
    leftBrow.length < 5 ||
    rightBrow.length < 5
  ) {
    return null;
  }

  const leftEyeCenter = { x: avgX(leftEye), y: avgY(leftEye) };
  const rightEyeCenter = { x: avgX(rightEye), y: avgY(rightEye) };
  const iod = dist(leftEyeCenter, rightEyeCenter);
  if (!Number.isFinite(iod) || iod < 8) return null;

  const eyeMid = {
    x: (leftEyeCenter.x + rightEyeCenter.x) / 2,
    y: (leftEyeCenter.y + rightEyeCenter.y) / 2,
  };
  const mouthMid = { x: avgX(mouth), y: avgY(mouth) };
  const leftBrowMid = { x: avgX(leftBrow), y: avgY(leftBrow) };
  const rightBrowMid = { x: avgX(rightBrow), y: avgY(rightBrow) };

  const raw = [
    dist(leftEye[0], leftEye[3]) / iod,
    dist(rightEye[0], rightEye[3]) / iod,
    dist(nose[0], nose[3]) / iod,
    dist(nose[4], nose[8]) / iod,
    dist(mouth[0], mouth[6]) / iod,
    dist(mouth[3], mouth[9]) / iod,
    dist(eyeMid, nose[3]) / iod,
    dist(eyeMid, mouthMid) / iod,
    dist(jaw[2], jaw[14]) / iod,
    dist(jaw[5], jaw[11]) / iod,
    dist(mouthMid, jaw[8]) / iod,
    (dist(leftBrowMid, leftEyeCenter) + dist(rightBrowMid, rightEyeCenter)) / (2 * iod),
  ];

  if (raw.some((v) => !Number.isFinite(v) || v <= 0 || v > 8)) return null;
  return raw.map((v) => Math.round(v * 100000) / 100000);
}

export function normalizeLandmarks(
  landmarks: faceapiType.FaceLandmarks68,
  vw: number,
  vh: number
): Array<{ x: number; y: number }> {
  return landmarks.positions.map((p) => ({
    x: Math.max(0, Math.min(1, p.x / vw)),
    y: Math.max(0, Math.min(1, p.y / vh)),
  }));
}

export function evaluatePose(
  landmarks: faceapiType.FaceLandmarks68,
  box: { x: number; width: number },
  scoreOk: boolean
) {
  const leftEye = landmarks.getLeftEye();
  const rightEye = landmarks.getRightEye();
  const mouth = landmarks.getMouth();
  const nose = landmarks.getNose();
  const jaw = landmarks.getJawOutline();

  const ear = (computeEyeAspectRatio(leftEye) + computeEyeAspectRatio(rightEye)) / 2;

  const leftEdge = jaw[0]?.x ?? box.x;
  const rightEdge = jaw[16]?.x ?? box.x + box.width;
  const noseTipX = nose[3]?.x ?? box.x + box.width / 2;
  const faceSpan = Math.max(1, rightEdge - leftEdge);
  const yawRatio = (noseTipX - leftEdge) / faceSpan;

  const leftEyeY = avgY(leftEye);
  const rightEyeY = avgY(rightEye);
  const interOcularX = Math.max(1, Math.abs(avgX(rightEye) - avgX(leftEye)));
  const rollRatio = Math.abs(leftEyeY - rightEyeY) / interOcularX;

  const eyeCenterY = (leftEyeY + rightEyeY) / 2;
  const mouthCenterY = avgY(mouth);
  const noseTipY = nose[3]?.y ?? (eyeCenterY + mouthCenterY) / 2;
  const verticalSpan = Math.max(1, mouthCenterY - eyeCenterY);
  const pitchRatio = (noseTipY - eyeCenterY) / verticalSpan;

  const poseOk =
    scoreOk &&
    yawRatio >= 0.22 &&
    yawRatio <= 0.78 &&
    pitchRatio >= 0.1 &&
    pitchRatio <= 0.88 &&
    rollRatio <= 0.3;

  return { ear, yawRatio, poseOk };
}

export function measureRegionQuality(
  source: CanvasImageSource,
  vw: number,
  vh: number,
  ctx: Canvas2DContextLike | null,
  livenessState: LivenessStreamState,
  box?: { x: number; y: number; width: number; height: number }
): {
  brightness: number;
  contrastStdDev: number;
  sharpnessScore: number;
  livenessHeatmap: FaceHeatmapAnalysis | null;
} {
  const w = 160;
  const h = 120;
  if (!ctx) {
    return { brightness: 128, contrastStdDev: 30, sharpnessScore: 15, livenessHeatmap: null };
  }
  ctx.drawImage(source, 0, 0, w, h);

  let sx = 0;
  let sy = 0;
  let sw = w;
  let sh = h;
  if (box && vw > 0 && vh > 0) {
    sx = Math.max(0, Math.floor((box.x / vw) * w));
    sy = Math.max(0, Math.floor((box.y / vh) * h));
    sw = Math.max(10, Math.min(w - sx, Math.floor((box.width / vw) * w)));
    sh = Math.max(10, Math.min(h - sy, Math.floor((box.height / vh) * h)));
  }

  const imageData = ctx.getImageData(sx, sy, sw, sh).data;
  const pixelCount = imageData.length / 4;
  if (pixelCount <= 0) {
    return { brightness: 128, contrastStdDev: 30, sharpnessScore: 15, livenessHeatmap: null };
  }

  const lumaGrid = new Float32Array(pixelCount);
  let totalLuma = 0;
  let totalSq = 0;
  let glarePixels = 0;
  for (let p = 0, i = 0; i < imageData.length; p++, i += 4) {
    const r = imageData[i];
    const g = imageData[i + 1];
    const b = imageData[i + 2];
    const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    lumaGrid[p] = luma;
    totalLuma += luma;
    totalSq += luma * luma;
    if (luma > 250 && Math.max(r, g, b) - Math.min(r, g, b) < 14) {
      glarePixels++;
    }
  }

  let gradSum = 0;
  let gradCount = 0;
  let highFreqAlternation = 0;
  let rippleCount = 0;
  for (let y = 0; y < sh - 1; y++) {
    for (let x = 0; x < sw - 1; x++) {
      const idx = y * sw + x;
      const gx = lumaGrid[idx + 1] - lumaGrid[idx];
      const gy = lumaGrid[idx + sw] - lumaGrid[idx];
      gradSum += Math.abs(gx) + Math.abs(gy);
      gradCount += 2;
      if (x < sw - 2) {
        const gx2 = lumaGrid[idx + 2] - lumaGrid[idx + 1];
        if (gx * gx2 < -28) {
          highFreqAlternation++;
        }
        rippleCount++;
      }
    }
  }
  const sharpnessScore = gradCount > 0 ? gradSum / gradCount : 15;
  const brightness = totalLuma / pixelCount;
  const variance = Math.max(0, totalSq / pixelCount - brightness * brightness);
  const contrastStdDev = Math.sqrt(variance);
  const glareRatio = Math.min(1, glarePixels / pixelCount);
  const moireRiskScore =
    rippleCount > 0 ? Math.min(1, (highFreqAlternation / rippleCount) * 3.2) : 0;

  let livenessHeatmap: FaceHeatmapAnalysis | null = null;
  if (box) {
    const gridCols = 8;
    const gridRows = 8;
    const totalCells = gridCols * gridRows;
    const cellLumaSum = new Float32Array(totalCells);
    const cellGradSum = new Float32Array(totalCells);
    const cellCounts = new Uint16Array(totalCells);

    for (let y = 0; y < sh; y++) {
      const gyCell = Math.min(gridRows - 1, Math.floor((y * gridRows) / sh));
      for (let x = 0; x < sw; x++) {
        const gxCell = Math.min(gridCols - 1, Math.floor((x * gridCols) / sw));
        const cIdx = gyCell * gridCols + gxCell;
        const pIdx = y * sw + x;
        cellLumaSum[cIdx] += lumaGrid[pIdx];
        const dx = x < sw - 1 ? Math.abs(lumaGrid[pIdx + 1] - lumaGrid[pIdx]) : 0;
        const dy = y < sh - 1 ? Math.abs(lumaGrid[pIdx + sw] - lumaGrid[pIdx]) : 0;
        cellGradSum[cIdx] += (dx + dy) * 0.5;
        cellCounts[cIdx]++;
      }
    }

    const curCellMeans = new Float32Array(totalCells);
    for (let c = 0; c < totalCells; c++) {
      curCellMeans[c] = cellCounts[c] > 0 ? cellLumaSum[c] / cellCounts[c] : brightness;
    }

    let motionDiffSum = 0;
    const cellMotion = new Float32Array(totalCells);
    if (livenessState.prevFaceCellMeans && livenessState.prevFaceCellMeans.length === totalCells) {
      let globalMeanDelta = 0;
      for (let c = 0; c < totalCells; c++) {
        globalMeanDelta += curCellMeans[c] - livenessState.prevFaceCellMeans[c];
      }
      globalMeanDelta /= totalCells;

      for (let c = 0; c < totalCells; c++) {
        const diff = Math.abs(
          curCellMeans[c] - livenessState.prevFaceCellMeans[c] - globalMeanDelta
        );
        cellMotion[c] = Math.min(1, diff / 6.5);
        motionDiffSum += diff;
      }
    }
    const meanMotion = totalCells > 0 ? motionDiffSum / totalCells : 0;
    if (livenessState.prevFaceCellMeans && meanMotion < 0.18) {
      livenessState.staticFrameStreak = Math.min(30, livenessState.staticFrameStreak + 1);
    } else {
      livenessState.staticFrameStreak = Math.max(0, livenessState.staticFrameStreak - 2);
    }
    livenessState.prevFaceCellMeans = curCellMeans;

    const textureScore = Math.max(
      0,
      Math.min(1, (contrastStdDev / 34) * 0.5 + (sharpnessScore / 15) * 0.5)
    );
    const motionParallaxScore = Math.max(0, Math.min(1, meanMotion / 1.8));

    const cells: number[] = [];
    for (let c = 0; c < totalCells; c++) {
      const avgGrad = cellCounts[c] > 0 ? cellGradSum[c] / cellCounts[c] : 0;
      const localTex = Math.min(1, avgGrad / 18);
      const localMotion = cellMotion[c];
      const energy = Math.max(
        0.1,
        Math.min(
          1,
          localTex * 0.6 + localMotion * 0.4 - glareRatio * 0.35 - moireRiskScore * 0.25
        )
      );
      cells.push(Math.round(energy * 100) / 100);
    }

    const screenSpoofRisk = glareRatio > 0.44 || moireRiskScore > 0.88;
    const photoStaticRisk =
      livenessState.staticFrameStreak >= 24 && contrastStdDev < 14 && motionParallaxScore < 0.05;

    let spoofStatus: FaceHeatmapAnalysis['spoofStatus'] = 'live_skin_verified';
    let spoofReason = 'Live skin texture and 3D facial micro-motion verified.';
    if (screenSpoofRisk) {
      spoofStatus = 'screen_glare_or_moire_risk';
      spoofReason =
        glareRatio > 0.44
          ? 'Strong screen glare detected. Present your real face.'
          : 'Digital screen pattern detected. Present your live face directly.';
    } else if (photoStaticRisk) {
      spoofStatus = 'low_motion_photo_risk';
      spoofReason =
        'Static flat image detected. Blink naturally to verify live 3D depth.';
    }

    livenessHeatmap = {
      gridCols,
      gridRows,
      cells,
      textureScore: Math.round(textureScore * 100) / 100,
      moireRiskScore: Math.round(moireRiskScore * 100) / 100,
      glareRatio: Math.round(glareRatio * 100) / 100,
      motionParallaxScore: Math.round(motionParallaxScore * 100) / 100,
      antiSpoofPassed: !screenSpoofRisk && !photoStaticRisk,
      spoofStatus,
      spoofReason,
    };
  }

  return { brightness, contrastStdDev, sharpnessScore, livenessHeatmap };
}

function evaluateFaceFraming(params: {
  box: { x: number; y: number; width: number; height: number };
  vw: number;
  vh: number;
  landmarks: faceapiType.FaceLandmarks68;
  scoreOk: boolean;
  brightness: number;
  contrastStdDev: number;
  sharpnessScore: number;
  livenessHeatmap: FaceHeatmapAnalysis | null;
}) {
  const {
    box,
    vw,
    vh,
    landmarks,
    scoreOk,
    brightness,
    contrastStdDev,
    sharpnessScore,
    livenessHeatmap,
  } = params;

  const lightingOk =
    brightness >= 24 &&
    brightness <= 250 &&
    contrastStdDev >= 6.5 &&
    sharpnessScore >= 1.8 &&
    (livenessHeatmap ? livenessHeatmap.antiSpoofPassed : true);

  const boxNorm = {
    x: box.x / vw,
    y: box.y / vh,
    width: box.width / vw,
    height: box.height / vh,
  };
  const centerX = boxNorm.x + boxNorm.width / 2;
  const centerY = boxNorm.y + boxNorm.height / 2;
  const widthRatio = boxNorm.width;

  // Detect and lock onto the face anywhere cleanly inside the camera view
  const insideBounds =
    boxNorm.x >= -0.02 &&
    boxNorm.x + boxNorm.width <= 1.02 &&
    boxNorm.y >= -0.02 &&
    boxNorm.y + boxNorm.height <= 1.02;
  const centeringOk =
    insideBounds && centerX > 0.06 && centerX < 0.94 && centerY > 0.06 && centerY < 0.94;
  const sizeOk = widthRatio >= 0.085 && widthRatio <= 0.88;

  const { ear, yawRatio, poseOk } = evaluatePose(landmarks, box, scoreOk);

  let guidanceMessage = 'Green Ready · Face detected and aligned.';
  if (livenessHeatmap && !livenessHeatmap.antiSpoofPassed) {
    guidanceMessage = livenessHeatmap.spoofReason;
  } else if (!lightingOk) {
    guidanceMessage =
      brightness < 24
        ? 'Room is too dark. Turn on light or face a brighter area.'
        : brightness > 250
          ? 'Overexposed glare behind face. Adjust angle slightly.'
          : 'Hold steady in clear light so face edges focus cleanly.';
  } else if (!sizeOk) {
    guidanceMessage =
      widthRatio < 0.085
        ? 'Move slightly closer so your face is clearly visible.'
        : 'Move slightly back so your full face fits in view.';
  } else if (!centeringOk) {
    guidanceMessage = 'Keep your full face inside the camera frame.';
  } else if (!poseOk) {
    guidanceMessage = 'Look toward the camera without tilting sharply.';
  }

  return {
    lightingOk,
    centeringOk,
    sizeOk,
    poseOk,
    ear,
    yawRatio,
    boxNorm,
    centerX,
    centerY,
    guidanceMessage,
  };
}

export async function runFaceDetectionPipeline(params: {
  faceapi: typeof faceapiType;
  surface: CanvasImageSource;
  vw: number;
  vh: number;
  qualityCtx: Canvas2DContextLike | null;
  livenessState: LivenessStreamState;
  withDescriptor: boolean;
  ensureSsdModelLoaded: () => Promise<void>;
}): Promise<FrameAnalysisResult> {
  const {
    faceapi,
    surface,
    vw,
    vh,
    qualityCtx,
    livenessState,
    withDescriptor,
    ensureSsdModelLoaded,
  } = params;

  const netInput = surface as faceapiType.TNetInput;

  if (withDescriptor) {
    const tinyOptions = new faceapi.TinyFaceDetectorOptions({
      inputSize: 320,
      scoreThreshold: 0.3,
    });
    let detections = await faceapi
      .detectAllFaces(netInput, tinyOptions)
      .withFaceLandmarks()
      .withFaceDescriptors();

    if (detections.length === 0) {
      try {
        await ensureSsdModelLoaded();
        const ssdOptions = new faceapi.SsdMobilenetv1Options({
          minConfidence: 0.4,
        });
        detections = await faceapi
          .detectAllFaces(netInput, ssdOptions)
          .withFaceLandmarks()
          .withFaceDescriptors();
      } catch {
        // Keep empty detections if SSD fallback cannot run
      }
    }

    if (detections.length === 0) {
      livenessState.resetHeatmapMotion();
      const { brightness, sharpnessScore } = measureRegionQuality(
        surface,
        vw,
        vh,
        qualityCtx,
        livenessState
      );
      return {
        faceCount: 0,
        brightness,
        sharpnessScore,
        lightingOk: brightness >= 24,
        centeringOk: false,
        sizeOk: false,
        poseOk: false,
        guidanceMessage:
          brightness < 24
            ? 'Poor lighting detected. Move to a brighter area and face the camera.'
            : 'Searching for your face anywhere in view...',
        ear: null,
        yawRatio: null,
        descriptor: null,
        landmarkGeometry: null,
        box: null,
        boxNorm: null,
        boxCenter: null,
        landmarkPoints: null,
        livenessHeatmap: null,
      };
    }

    if (detections.length > 1) {
      livenessState.resetHeatmapMotion();
      const { brightness, sharpnessScore } = measureRegionQuality(
        surface,
        vw,
        vh,
        qualityCtx,
        livenessState
      );
      return {
        faceCount: detections.length,
        brightness,
        sharpnessScore,
        lightingOk: brightness >= 24,
        centeringOk: false,
        sizeOk: false,
        poseOk: false,
        guidanceMessage: `Multiple faces detected (${detections.length}). Only one person may appear in the frame.`,
        ear: null,
        yawRatio: null,
        descriptor: null,
        landmarkGeometry: null,
        box: null,
        boxNorm: null,
        boxCenter: null,
        landmarkPoints: null,
        livenessHeatmap: null,
      };
    }

    const det = detections[0];
    const box = det.detection.box;
    const { brightness, contrastStdDev, sharpnessScore, livenessHeatmap } = measureRegionQuality(
      surface,
      vw,
      vh,
      qualityCtx,
      livenessState,
      box
    );
    const evaluated = evaluateFaceFraming({
      box,
      vw,
      vh,
      landmarks: det.landmarks,
      scoreOk: det.detection.score >= 0.28,
      brightness,
      contrastStdDev,
      sharpnessScore,
      livenessHeatmap,
    });
    const landmarkGeometry = computeLandmarkGeometry(det.landmarks);
    const landmarkPoints = normalizeLandmarks(det.landmarks, vw, vh);

    return {
      faceCount: 1,
      brightness,
      sharpnessScore,
      lightingOk: evaluated.lightingOk,
      centeringOk: evaluated.centeringOk,
      sizeOk: evaluated.sizeOk,
      poseOk: evaluated.poseOk,
      guidanceMessage: evaluated.guidanceMessage,
      ear: evaluated.ear,
      yawRatio: evaluated.yawRatio,
      descriptor: Array.from(det.descriptor),
      landmarkGeometry,
      box: { x: box.x, y: box.y, width: box.width, height: box.height },
      boxNorm: evaluated.boxNorm,
      boxCenter: { x: evaluated.centerX, y: evaluated.centerY },
      landmarkPoints,
      livenessHeatmap,
    };
  }

  const detectorOptions = new faceapi.TinyFaceDetectorOptions({
    inputSize: 320,
    scoreThreshold: 0.28,
  });
  let detections = await faceapi
    .detectAllFaces(netInput, detectorOptions)
    .withFaceLandmarks();

  if (detections.length === 0) {
    livenessState.missedTinyStreak += 1;
    if (livenessState.missedTinyStreak >= 2) {
      try {
        await ensureSsdModelLoaded();
        const ssdOptions = new faceapi.SsdMobilenetv1Options({
          minConfidence: 0.38,
        });
        detections = await faceapi
          .detectAllFaces(netInput, ssdOptions)
          .withFaceLandmarks();
      } catch {
        // Ignore SSD fallback failures
      }
    }
  } else {
    livenessState.missedTinyStreak = 0;
  }

  if (detections.length === 0) {
    livenessState.resetHeatmapMotion();
    const { brightness, sharpnessScore } = measureRegionQuality(
      surface,
      vw,
      vh,
      qualityCtx,
      livenessState
    );
    return {
      faceCount: 0,
      brightness,
      sharpnessScore,
      lightingOk: brightness >= 24,
      centeringOk: false,
      sizeOk: false,
      poseOk: false,
      guidanceMessage:
        brightness < 24
          ? 'Poor lighting detected. Move to a brighter area.'
          : 'Looking for your face anywhere in camera view...',
      ear: null,
      yawRatio: null,
      descriptor: null,
      landmarkGeometry: null,
      box: null,
      boxNorm: null,
      boxCenter: null,
      landmarkPoints: null,
      livenessHeatmap: null,
    };
  }

  if (detections.length > 1) {
    livenessState.resetHeatmapMotion();
    return {
      faceCount: detections.length,
      brightness: 128,
      sharpnessScore: 15,
      lightingOk: true,
      centeringOk: false,
      sizeOk: false,
      poseOk: false,
      guidanceMessage: `Multiple faces detected (${detections.length}). Ensure only your face is visible.`,
      ear: null,
      yawRatio: null,
      descriptor: null,
      landmarkGeometry: null,
      box: null,
      boxNorm: null,
      boxCenter: null,
      landmarkPoints: null,
      livenessHeatmap: null,
    };
  }

  const det = detections[0];
  const box = det.detection.box;
  const { brightness, contrastStdDev, sharpnessScore, livenessHeatmap } = measureRegionQuality(
    surface,
    vw,
    vh,
    qualityCtx,
    livenessState,
    box
  );
  const evaluated = evaluateFaceFraming({
    box,
    vw,
    vh,
    landmarks: det.landmarks,
    scoreOk: det.detection.score >= 0.25,
    brightness,
    contrastStdDev,
    sharpnessScore,
    livenessHeatmap,
  });
  const landmarkGeometry = computeLandmarkGeometry(det.landmarks);
  const landmarkPoints = normalizeLandmarks(det.landmarks, vw, vh);

  return {
    faceCount: 1,
    brightness,
    sharpnessScore,
    lightingOk: evaluated.lightingOk,
    centeringOk: evaluated.centeringOk,
    sizeOk: evaluated.sizeOk,
    poseOk: evaluated.poseOk,
    guidanceMessage: evaluated.guidanceMessage,
    ear: evaluated.ear,
    yawRatio: evaluated.yawRatio,
    descriptor: null,
    landmarkGeometry,
    box: { x: box.x, y: box.y, width: box.width, height: box.height },
    boxNorm: evaluated.boxNorm,
    boxCenter: { x: evaluated.centerX, y: evaluated.centerY },
    landmarkPoints,
    livenessHeatmap,
  };
}

export interface FaceCalibrationStep {
  id: 'detection' | 'position' | 'lighting' | 'pose';
  label: string;
  passed: boolean;
  detail: string;
}

export interface FaceCalibrationStatus {
  confidenceScore: number;
  tier: 'optimal' | 'adjusting' | 'poor';
  headline: string;
  instruction: string;
  isReady: boolean;
  steps: FaceCalibrationStep[];
}

export function computeFaceCalibrationStatus(
  analysis: FrameAnalysisResult | null,
  blinkDetected = false
): FaceCalibrationStatus {
  if (!analysis) {
    return {
      confidenceScore: 0,
      tier: 'poor',
      headline: 'Preparing Camera Calibration',
      instruction: 'Hold steady while the live face detector initializes your camera view.',
      isReady: false,
      steps: [
        { id: 'detection', label: 'Face Lock', passed: false, detail: 'Initializing...' },
        { id: 'position', label: 'Position & Distance', passed: false, detail: 'Waiting for frame' },
        { id: 'lighting', label: 'Lighting & Clarity', passed: false, detail: 'Checking light' },
        { id: 'pose', label: 'Head Alignment', passed: false, detail: 'Waiting for landmarks' },
      ],
    };
  }

  if (analysis.faceCount === 0) {
    const ambientLightOk = analysis.brightness >= 24 && analysis.brightness <= 250;
    return {
      confidenceScore: ambientLightOk ? 12 : 4,
      tier: 'poor',
      headline: 'No Face Detected',
      instruction: ambientLightOk
        ? 'Move into the camera view and keep your face uncovered so auto-tracking locks on.'
        : analysis.brightness < 24
          ? 'Camera view is very dark — turn on a front light and step into the frame.'
          : 'Strong glare detected — step out of direct backlight into the camera view.',
      isReady: false,
      steps: [
        { id: 'detection', label: 'Face Lock', passed: false, detail: 'No face visible' },
        { id: 'position', label: 'Position & Distance', passed: false, detail: 'Step into frame' },
        {
          id: 'lighting',
          label: 'Lighting & Clarity',
          passed: ambientLightOk,
          detail: ambientLightOk ? `Ambient OK (${Math.round(analysis.brightness)})` : 'Poor lighting',
        },
        { id: 'pose', label: 'Head Alignment', passed: false, detail: 'Awaiting face' },
      ],
    };
  }

  if (analysis.faceCount > 1) {
    return {
      confidenceScore: 15,
      tier: 'poor',
      headline: `${analysis.faceCount} Faces in Frame`,
      instruction: 'Ensure only your own face is visible in front of the camera before registering.',
      isReady: false,
      steps: [
        {
          id: 'detection',
          label: 'Face Lock',
          passed: false,
          detail: `${analysis.faceCount} faces detected`,
        },
        { id: 'position', label: 'Position & Distance', passed: false, detail: 'Single person only' },
        { id: 'lighting', label: 'Lighting & Clarity', passed: true, detail: 'Visible' },
        { id: 'pose', label: 'Head Alignment', passed: false, detail: 'Paused' },
      ],
    };
  }

  const boxW = analysis.boxNorm?.width ?? 0.25;
  const centerX = analysis.boxCenter?.x ?? 0.5;
  const centerY = analysis.boxCenter?.y ?? 0.5;
  const yaw = analysis.yawRatio ?? 0.5;
  const sharpness = analysis.sharpnessScore ?? 10;

  // 1. Detection score (0..25)
  const detectionPts = 25;

  // 2. Position & Distance score (0..25)
  let positionPts = 0;
  let positionDetail = 'Centered & clear';
  const positionPassed = analysis.centeringOk && analysis.sizeOk;
  if (positionPassed) {
    const centerPenalty =
      Math.max(0, Math.abs(centerX - 0.5) - 0.12) * 14 +
      Math.max(0, Math.abs(centerY - 0.5) - 0.12) * 14;
    const idealSizeBonus = boxW >= 0.16 && boxW <= 0.58 ? 5 : 2;
    positionPts = Math.round(Math.max(18, Math.min(25, 20 + idealSizeBonus - centerPenalty)));
    positionDetail =
      boxW < 0.14
        ? 'Detected (move slightly closer for best speed)'
        : Math.abs(centerX - 0.5) <= 0.22 && Math.abs(centerY - 0.5) <= 0.22
          ? 'Optimal Framing'
          : 'Tracked cleanly in view';
  } else if (!analysis.sizeOk) {
    positionPts = boxW < 0.085 ? 8 : 10;
    positionDetail = boxW < 0.085 ? 'Too far — move closer' : 'Too close — move slightly back';
  } else {
    positionPts = 11;
    positionDetail = 'Keep full face inside frame';
  }

  // 3. Lighting & Anti-Spoof score (0..25)
  let lightingPts = 0;
  let lightingDetail = `Clear (${Math.round(analysis.brightness)})`;
  const antiSpoofOk = analysis.livenessHeatmap ? analysis.livenessHeatmap.antiSpoofPassed : true;
  const lightingPassed = analysis.lightingOk && antiSpoofOk;
  if (lightingPassed) {
    const brightnessDist = Math.abs(analysis.brightness - 132);
    const brightFactor = Math.max(0, 1 - brightnessDist / 130); // 0..1
    const sharpFactor = Math.min(1, sharpness / 8); // 0..1
    lightingPts = Math.round(18 + brightFactor * 4 + sharpFactor * 3);
    lightingDetail = `Clear light (${Math.round(analysis.brightness)})`;
  } else if (!antiSpoofOk) {
    lightingPts = 7;
    lightingDetail = analysis.livenessHeatmap?.spoofReason || 'Avoid screen glare / static frame';
  } else if (analysis.brightness < 24) {
    lightingPts = 7;
    lightingDetail = 'Too dark — add front lighting';
  } else if (analysis.brightness > 250) {
    lightingPts = 8;
    lightingDetail = 'Overexposed glare behind face';
  } else {
    lightingPts = 12;
    lightingDetail = 'Hold steady to sharpen focus';
  }

  // 4. Pose & Eye Alignment score (0..25)
  let posePts = 0;
  let poseDetail = 'Aligned facing camera';
  if (analysis.poseOk) {
    const yawDiff = Math.abs(yaw - 0.5);
    const yawScore = Math.max(0, 1 - yawDiff / 0.28);
    posePts = Math.round(19 + yawScore * 4 + (blinkDetected ? 2 : 0));
    poseDetail = blinkDetected ? 'Aligned · Blink Verified' : 'Aligned facing camera';
  } else {
    posePts = 10;
    poseDetail =
      yaw < 0.22 || yaw > 0.78
        ? 'Turn slightly toward camera'
        : 'Keep head level (no sharp tilt)';
  }

  const confidenceScore = Math.max(0, Math.min(100, detectionPts + positionPts + lightingPts + posePts));
  const isReady = positionPassed && lightingPassed && analysis.poseOk && confidenceScore >= 72;

  let instruction = '';
  let headline = '';
  if (!lightingPassed) {
    headline = 'Adjust Lighting or Focus';
    instruction =
      !antiSpoofOk && analysis.livenessHeatmap?.spoofReason
        ? analysis.livenessHeatmap.spoofReason
        : analysis.brightness < 24
          ? 'Your face is too dark. Turn on a front light or face a brighter area.'
          : analysis.brightness > 250
            ? 'Reduce bright glare behind your face and angle slightly away from direct light.'
            : 'Hold steady for a moment so your facial edges come into sharp focus.';
  } else if (!analysis.sizeOk) {
    headline = boxW < 0.085 ? 'Move Closer to Camera' : 'Step Slightly Back';
    instruction =
      boxW < 0.085
        ? 'Move closer so your face is clearly sized for fast 3-sample capture.'
        : 'Move slightly back from the camera so your entire face and chin fit comfortably.';
  } else if (!analysis.centeringOk) {
    headline = 'Keep Full Face Inside Frame';
    instruction = 'Adjust slightly so your forehead, eyes, and chin stay completely inside the camera border.';
  } else if (!analysis.poseOk) {
    headline = 'Face Straight Ahead';
    instruction =
      yaw < 0.22 || yaw > 0.78
        ? 'Look straight toward the camera lens instead of turning sideways.'
        : 'Keep your head level without tilting sharply up, down, or sideways.';
  } else if (blinkDetected) {
    headline = 'Optimal Calibration Confirmed';
    instruction = 'Perfect lighting, alignment, and live blink verified. Proceed to capture your Face ID within the 15-second window.';
  } else {
    headline = 'Ready for Fast Auto-Capture';
    instruction = 'Position and lighting look great! Blink naturally once to test liveness, or proceed straight to Face ID capture.';
  }

  const tier: FaceCalibrationStatus['tier'] = isReady
    ? confidenceScore >= 82
      ? 'optimal'
      : 'adjusting'
    : confidenceScore >= 60
      ? 'adjusting'
      : 'poor';

  return {
    confidenceScore,
    tier,
    headline,
    instruction,
    isReady,
    steps: [
      { id: 'detection', label: 'Face Lock', passed: true, detail: '1 Face Tracked' },
      { id: 'position', label: 'Position & Distance', passed: positionPassed, detail: positionDetail },
      { id: 'lighting', label: 'Lighting & Clarity', passed: lightingPassed, detail: lightingDetail },
      { id: 'pose', label: 'Head Alignment', passed: analysis.poseOk, detail: poseDetail },
    ],
  };
}

