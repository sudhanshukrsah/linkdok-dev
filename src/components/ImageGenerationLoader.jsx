import { useEffect, useRef, useState } from "react";
import "./ImageGenerationLoader.css";

const DEFAULT_COLORS = ["var(--accent)", "var(--bg-tertiary)"];

/**
 * Water-fill pixel-wave loader for image generation:
 * - Removes center text & prompt overlay
 * - Fills container from bottom to top with a shimmering dual-sine liquid wave
 * - Shows a subtle 1%-99% progress badge in the top-right corner
 */
export function ImageGenerationLoader({
  cellSize = 3,
  gap = 1,
  waveAmplitude = 9,
  colors = DEFAULT_COLORS,
  overlayOpacity = 0.16,
}) {
  const canvasRef = useRef(null);
  const wrapRef = useRef(null);
  const [percent, setPercent] = useState(1);

  useEffect(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap) return;

    const ctx = canvas.getContext("2d");
    let rafId = 0;
    const startTime = performance.now();
    let lastShownPct = 1;

    const resolveColor = (c) => {
      if (!c.startsWith("var(")) return c;
      const varName = c.slice(4, -1).trim();
      const val = getComputedStyle(document.documentElement).getPropertyValue(varName).trim();
      return val || "#57cdb8";
    };

    const primaryColor = resolveColor(colors[0] || "#57cdb8");
    const secondaryColor = resolveColor(colors[1] || "#12302d");

    const resize = () => {
      const rect = wrap.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.max(1, Math.floor(rect.width * dpr));
      canvas.height = Math.max(1, Math.floor(rect.height * dpr));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };

    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(wrap);

    const step = cellSize + gap;

    const draw = (now) => {
      const rect = wrap.getBoundingClientRect();
      const w = rect.width;
      const h = rect.height;
      ctx.clearRect(0, 0, w, h);

      // Asymptotic fill progress: climbs smoothly from 1% toward 96%
      const elapsedSec = (now - startTime) / 1000;
      const fillRatio = Math.min(0.96, 0.02 + 0.94 * (1 - Math.exp(-elapsedSec / 4.5)));
      const pct = Math.max(1, Math.min(99, Math.round(fillRatio * 100)));
      if (pct !== lastShownPct) {
        lastShownPct = pct;
        setPercent(pct);
      }

      // Subtle empty-container grid backdrop
      ctx.fillStyle = secondaryColor;
      ctx.globalAlpha = overlayOpacity;
      ctx.fillRect(0, 0, w, h);

      const waterTopY = h * (1 - fillRatio);
      const cols = Math.ceil(w / step);
      const rows = Math.ceil(h / step);
      const crestBand = 24;

      for (let c = 0; c < cols; c++) {
        const x = c * step;
        const normX = x / Math.max(1, w);
        // Dual-frequency liquid surface wave
        const waveY =
          waterTopY +
          Math.sin(normX * Math.PI * 3 + now * 0.0038) * waveAmplitude +
          Math.cos(normX * Math.PI * 5 - now * 0.0024) * (waveAmplitude * 0.45);

        for (let r = 0; r < rows; r++) {
          const y = r * step;
          if (y < waveY - 2) {
            // Faint dry grid above water line
            ctx.globalAlpha = 0.06;
            ctx.fillStyle = secondaryColor;
            ctx.fillRect(x, y, cellSize, cellSize);
            continue;
          }

          const depth = y - waveY;
          if (depth < crestBand) {
            // Bright shimmering crest right at the rising water surface
            const crestIntensity = 1 - Math.max(0, depth) / crestBand;
            ctx.globalAlpha = 0.48 + crestIntensity * 0.5;
            ctx.fillStyle = primaryColor;
            ctx.fillRect(x, y, cellSize, cellSize);
          } else {
            // Submerged pixel water body with subtle depth shimmer
            const shimmer = 0.28 + 0.14 * Math.sin(normX * 8 + r * 0.35 - now * 0.003);
            ctx.globalAlpha = shimmer;
            ctx.fillStyle = primaryColor;
            ctx.fillRect(x, y, cellSize, cellSize);
          }
        }
      }

      ctx.globalAlpha = 1;
      rafId = requestAnimationFrame(draw);
    };

    rafId = requestAnimationFrame(draw);

    return () => {
      cancelAnimationFrame(rafId);
      ro.disconnect();
    };
  }, [cellSize, gap, waveAmplitude, colors, overlayOpacity]);

  return (
    <div className="img-gen-loader-card" ref={wrapRef} role="status" aria-live="polite" aria-label={`Generating image ${percent}%`}>
      <canvas ref={canvasRef} className="img-gen-loader-canvas" />
      <span className="img-gen-percent-badge">{percent}%</span>
    </div>
  );
}
