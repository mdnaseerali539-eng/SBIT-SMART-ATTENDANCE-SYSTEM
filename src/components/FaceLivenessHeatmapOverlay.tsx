import React, { useEffect, useRef, useState } from 'react';
import { Eye, EyeOff, ShieldAlert, ShieldCheck } from 'lucide-react';
import type { FrameAnalysisResult } from '../lib/faceEngine';

interface FaceLivenessHeatmapOverlayProps {
  videoRef: React.RefObject<HTMLVideoElement | null>;
  analysis: FrameAnalysisResult | null;
  cameraReady: boolean;
  blinkDetected?: boolean;
}

function heatColorForEnergy(energy: number, antiSpoofPassed: boolean): [number, number, number, number] {
  const clamped = Math.max(0, Math.min(1, energy));
  if (!antiSpoofPassed) {
    // High-visibility amber-to-crimson alert palette for photo/screen spoof risk
    const r = Math.round(215 + 40 * clamped);
    const g = Math.round(145 * (1 - clamped));
    const b = 36;
    return [r, g, b, 0.24 + clamped * 0.28];
  }

  // Biometric depth/thermal spectrum: cool slate-cyan (low edge) -> emerald -> warm amber (high 3D texture & motion)
  if (clamped < 0.35) {
    const t = clamped / 0.35;
    return [
      Math.round(14 + t * 8),
      Math.round(116 + t * 72),
      Math.round(180 - t * 25),
      0.16 + t * 0.14,
    ];
  }
  if (clamped < 0.72) {
    const t = (clamped - 0.35) / 0.37;
    return [
      Math.round(22 + t * 212),
      Math.round(188 + t * 22),
      Math.round(155 - t * 115),
      0.26 + t * 0.14,
    ];
  }
  const t = (clamped - 0.72) / 0.28;
  return [
    Math.round(234 + t * 18),
    Math.round(210 - t * 115),
    Math.round(40 - t * 16),
    0.34 + t * 0.14,
  ];
}

export const FaceLivenessHeatmapOverlay: React.FC<FaceLivenessHeatmapOverlayProps> = ({
  videoRef,
  analysis,
  cameraReady,
  blinkDetected = false,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [heatmapVisible, setHeatmapVisible] = useState(true);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    const cw = canvas.clientWidth || 640;
    const ch = canvas.clientHeight || 360;
    if (canvas.width !== Math.round(cw * dpr) || canvas.height !== Math.round(ch * dpr)) {
      canvas.width = Math.round(cw * dpr);
      canvas.height = Math.round(ch * dpr);
    }

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cw, ch);

    if (!cameraReady || !heatmapVisible || !analysis || analysis.faceCount !== 1 || !analysis.boxNorm) {
      ctx.restore();
      return;
    }

    const video = videoRef.current;
    const vw = video?.videoWidth || 640;
    const vh = video?.videoHeight || 480;

    // Match Tailwind object-cover + scale-x-[-1] geometry
    const coverScale = Math.max(cw / vw, ch / vh);
    const drawW = vw * coverScale;
    const drawH = vh * coverScale;
    const offsetX = (cw - drawW) / 2;
    const offsetY = (ch - drawH) / 2;

    const mapX = (nx: number) => offsetX + (1 - nx) * drawW;
    const mapY = (ny: number) => offsetY + ny * drawH;

    const bn = analysis.boxNorm;
    const xRight = mapX(bn.x);
    const xLeft = mapX(bn.x + bn.width);
    const boxX = Math.min(xLeft, xRight);
    const boxW = Math.abs(xRight - xLeft);
    const boxY = mapY(bn.y);
    const boxH = bn.height * drawH;

    const heatmap = analysis.livenessHeatmap;
    const antiSpoofOk = heatmap ? heatmap.antiSpoofPassed : true;
    const faceReadyGreen =
      analysis.faceCount === 1 &&
      analysis.lightingOk &&
      analysis.centeringOk &&
      analysis.sizeOk &&
      analysis.poseOk &&
      antiSpoofOk;

    // 1. Face-contoured thermal/depth liveness heatmap clipped smoothly inside face ellipse
    if (heatmap && heatmap.cells.length === heatmap.gridCols * heatmap.gridRows) {
      ctx.save();
      ctx.beginPath();
      ctx.ellipse(
        boxX + boxW / 2,
        boxY + boxH * 0.48,
        boxW * 0.54,
        boxH * 0.62,
        0,
        0,
        Math.PI * 2
      );
      ctx.clip();

      const cols = heatmap.gridCols;
      const rows = heatmap.gridRows;
      const cellW = boxW / cols;
      const cellH = boxH / rows;

      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          // Mirror column index because the video canvas is mirrored horizontally
          const mirroredCol = cols - 1 - c;
          const energy = heatmap.cells[r * cols + mirroredCol] ?? 0.3;
          const [red, green, blue, alpha] = heatColorForEnergy(energy, antiSpoofOk);
          const cx = boxX + (c + 0.5) * cellW;
          const cy = boxY + (r + 0.5) * cellH;
          const radius = Math.max(cellW, cellH) * 1.15;

          const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, radius);
          grad.addColorStop(0, `rgba(${red}, ${green}, ${blue}, ${alpha.toFixed(3)})`);
          grad.addColorStop(1, `rgba(${red}, ${green}, ${blue}, 0)`);
          ctx.fillStyle = grad;
          ctx.fillRect(cx - radius, cy - radius, radius * 2, radius * 2);
        }
      }
      ctx.restore();
    }

    // 2. Landmark mesh contour lines over eyes, brows, nose ridge, mouth, and jawline
    if (analysis.landmarkPoints && analysis.landmarkPoints.length === 68) {
      const pts = analysis.landmarkPoints.map((p) => ({ x: mapX(p.x), y: mapY(p.y) }));
      const strokePolyline = (indices: number[], close = false) => {
        if (indices.length < 2) return;
        ctx.beginPath();
        ctx.moveTo(pts[indices[0]].x, pts[indices[0]].y);
        for (let i = 1; i < indices.length; i++) {
          ctx.lineTo(pts[indices[i]].x, pts[indices[i]].y);
        }
        if (close) ctx.closePath();
        ctx.stroke();
      };

      ctx.strokeStyle = antiSpoofOk
        ? blinkDetected || faceReadyGreen
          ? 'rgba(52, 211, 153, 0.88)'
          : 'rgba(125, 211, 252, 0.78)'
        : 'rgba(248, 113, 113, 0.85)';
      ctx.lineWidth = 1.35;

      strokePolyline([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]); // Jaw
      strokePolyline([17, 18, 19, 20, 21]); // Left brow
      strokePolyline([22, 23, 24, 25, 26]); // Right brow
      strokePolyline([27, 28, 29, 30]); // Nose bridge
      strokePolyline([31, 32, 33, 34, 35]); // Nose base
      strokePolyline([36, 37, 38, 39, 40, 41], true); // Left eye
      strokePolyline([42, 43, 44, 45, 46, 47], true); // Right eye
      strokePolyline([48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59], true); // Mouth

      ctx.fillStyle = antiSpoofOk ? 'rgba(255, 255, 255, 0.78)' : 'rgba(254, 202, 202, 0.85)';
      for (const p of pts) {
        ctx.beginPath();
        ctx.arc(p.x, p.y, 1.4, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // 3. Dynamic auto-tracking oval & green-signal corner brackets around detected face ROI
    const padX = boxW * 0.08;
    const padY = boxH * 0.08;
    const rx = boxX - padX;
    const ry = boxY - padY;
    const rw = boxW + padX * 2;
    const rh = boxH + padY * 2;
    const bracket = Math.min(24, rw * 0.2, rh * 0.2);

    ctx.save();
    ctx.beginPath();
    ctx.ellipse(
      boxX + boxW / 2,
      boxY + boxH * 0.48,
      boxW * 0.56,
      boxH * 0.64,
      0,
      0,
      Math.PI * 2
    );
    ctx.strokeStyle = !antiSpoofOk
      ? 'rgba(239, 68, 68, 0.88)'
      : faceReadyGreen
        ? 'rgba(34, 197, 94, 0.92)'
        : 'rgba(251, 191, 36, 0.85)';
    ctx.lineWidth = faceReadyGreen ? 2.5 : 1.75;
    if (!faceReadyGreen && antiSpoofOk) {
      ctx.setLineDash([6, 4]);
    }
    ctx.stroke();
    ctx.restore();

    ctx.strokeStyle = !antiSpoofOk
      ? 'rgba(239, 68, 68, 0.95)'
      : faceReadyGreen
        ? 'rgba(34, 197, 94, 0.98)'
        : 'rgba(251, 191, 36, 0.95)';
    ctx.lineWidth = faceReadyGreen ? 3 : 2.25;
    ctx.beginPath();
    // Top-left
    ctx.moveTo(rx, ry + bracket);
    ctx.lineTo(rx, ry);
    ctx.lineTo(rx + bracket, ry);
    // Top-right
    ctx.moveTo(rx + rw - bracket, ry);
    ctx.lineTo(rx + rw, ry);
    ctx.lineTo(rx + rw, ry + bracket);
    // Bottom-left
    ctx.moveTo(rx, ry + rh - bracket);
    ctx.lineTo(rx, ry + rh);
    ctx.lineTo(rx + bracket, ry + rh);
    // Bottom-right
    ctx.moveTo(rx + rw - bracket, ry + rh);
    ctx.lineTo(rx + rw, ry + rh);
    ctx.lineTo(rx + rw, ry + rh - bracket);
    ctx.stroke();

    ctx.restore();
  }, [analysis, cameraReady, heatmapVisible, blinkDetected, videoRef]);

  const heatmap = analysis?.livenessHeatmap ?? null;
  const antiSpoofOk = heatmap ? heatmap.antiSpoofPassed : true;
  const isFaceGreen = Boolean(
    cameraReady &&
      analysis?.faceCount === 1 &&
      analysis.lightingOk &&
      analysis.centeringOk &&
      analysis.sizeOk &&
      analysis.poseOk &&
      antiSpoofOk
  );

  return (
    <>
      <canvas
        ref={canvasRef}
        className="pointer-events-none absolute inset-0 h-full w-full"
        aria-hidden="true"
      />

      {/* Top-Left Live Auto-Track Green Signal Badge */}
      {cameraReady && (
        <div className="pointer-events-none absolute top-2.5 left-2.5 z-10">
          <div
            className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-[11px] font-semibold backdrop-blur-xs ${
              isFaceGreen
                ? 'border-emerald-400/70 bg-emerald-950/80 text-emerald-300'
                : analysis?.faceCount === 1 && !antiSpoofOk
                  ? 'border-red-400/70 bg-red-950/80 text-red-200'
                  : 'border-white/25 bg-slate-950/75 text-slate-200'
            }`}
          >
            <span
              className={`h-2 w-2 rounded-full ${
                isFaceGreen
                  ? 'bg-emerald-400 animate-pulse'
                  : analysis?.faceCount === 1
                    ? 'bg-amber-400'
                    : 'bg-slate-400'
              }`}
            />
            {isFaceGreen
              ? blinkDetected
                ? 'Green Ready · Blink Verified'
                : 'Green Ready · Face Tracked'
              : analysis?.faceCount === 1
                ? 'Face Found · Adjusting'
                : 'Scanning Frame...'}
          </div>
        </div>
      )}

      {/* Interactive Heatmap Visibility Toggle */}
      {cameraReady && (
        <div className="absolute top-2.5 right-2.5 z-10">
          <button
            type="button"
            onClick={() => setHeatmapVisible((v) => !v)}
            className="inline-flex items-center gap-1.5 rounded-md border border-white/25 bg-slate-950/75 px-2.5 py-1 text-[11px] font-medium text-white backdrop-blur-xs hover:bg-slate-900 whitespace-nowrap shrink-0"
          >
            {heatmapVisible ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
            {heatmapVisible ? 'Heatmap On' : 'Heatmap Off'}
          </button>
        </div>
      )}

      {/* Measured Contrast Bottom Scrim for Anti-Spoofing & Liveness Telemetry */}
      {cameraReady && analysis?.faceCount === 1 && heatmap && (
        <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-slate-950/85 via-slate-950/45 to-transparent px-3.5 pt-6 pb-2.5 text-[11px] text-white">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 font-medium">
              {antiSpoofOk ? (
                <ShieldCheck className="h-3.5 w-3.5 text-emerald-400 shrink-0" />
              ) : (
                <ShieldAlert className="h-3.5 w-3.5 text-red-400 shrink-0" />
              )}
              <span>
                {antiSpoofOk
                  ? 'Auto-Tracking Active · Anti-Spoof Verified'
                  : 'Anti-Spoof Alert · Present Live Face'}
              </span>
            </div>
            <div className="font-mono-tabular text-slate-200">
              Texture {Math.round(heatmap.textureScore * 100)}% · Motion{' '}
              {Math.round(heatmap.motionParallaxScore * 100)}%
              {heatmap.glareRatio > 0.15
                ? ` · Glare ${Math.round(heatmap.glareRatio * 100)}%`
                : ''}
            </div>
          </div>
        </div>
      )}
    </>
  );
};
