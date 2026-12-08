import { useEffect, useMemo, useRef, useState } from "react";
import { NEAR_DOTS_GEOMETRY, NEAR_DOTS_VIEWBOX, type NearDotCircle } from "./nearDotsGeometry.js";

const PAPER_RGB = "244,244,242";
const PAPER_HEX = "#f4f4f2";

/** Clamp value to [0, 1] (matches apps/terminal/src/crates/card/cardData.ts). */
function cl(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

/** Cubic ease-out curve (matches apps/terminal/src/crates/card/cardData.ts). */
function eo(x: number): number {
  return 1 - (1 - x) ** 3;
}

/** Deterministic LCG matching apps/terminal/src/crates/card/halftone.ts. */
function makeRnd(seedInit: number): () => number {
  let seed = (seedInit >>> 0) || 3;
  return () => {
    seed = (seed * 1103515245 + 12345) >>> 0;
    return (seed % 10000) / 10000;
  };
}

function isReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/** Alpha-bucketed Path2D dot batching (matches apps/terminal/src/components/share/plate.ts). */
function createDotBuckets() {
  const buckets = new Map<number, Path2D>();
  return {
    put(x: number, y: number, r: number, alpha: number) {
      if (alpha < 0.012 || r < 0.32) return;
      const step = Math.min(50, Math.max(1, Math.round(cl(alpha) * 50)));
      let path = buckets.get(step);
      if (!path) {
        path = new Path2D();
        buckets.set(step, path);
      }
      path.moveTo(x + r, y);
      path.arc(x, y, r, 0, Math.PI * 2);
    },
    fill(ctx: CanvasRenderingContext2D) {
      for (const [step, path] of buckets) {
        ctx.fillStyle = `rgba(${PAPER_RGB},${(step / 50).toFixed(2)})`;
        ctx.fill(path);
      }
    },
  };
}

/* ============================================================================
 * 1. DotLinkBreaker — Zero-Custody & Unlinkable Execution Halftone Sculpture
 * ============================================================================ */

export type LinkBreakerVariant = "hero" | "card";

export interface LinkBreakerDot {
  readonly x: number;
  readonly y: number;
  readonly r: number;
  readonly baseAlpha: number;
  readonly role: "vault" | "veil" | "wallet";
  readonly clusterIndex: number;
  readonly colIndex: number;
  readonly ny: number;
  readonly phase: number;
  /** Local offset inside its parent wallet cluster (used for smooth re-seeding). */
  readonly localX: number;
  readonly localY: number;
}

export interface LinkBreakerWalletCenter {
  readonly x: number;
  readonly y: number;
  readonly radius: number;
  readonly driftPhase: number;
  readonly driftAmpX: number;
  readonly driftAmpY: number;
}

export interface LinkBreakerLayout {
  readonly width: number;
  readonly height: number;
  readonly vaultCenter: { readonly x: number; readonly y: number; readonly radius: number };
  readonly veilBounds: { readonly xMin: number; readonly xMax: number; readonly centerX: number };
  readonly walletCenters: readonly LinkBreakerWalletCenter[];
  readonly dots: readonly LinkBreakerDot[];
}

/**
 * Generates deterministic, non-overlapping fresh wallet centers on the right side
 * of the privacy veil so clicking/tapping visibly re-seeds unlinkable W_k wallets.
 */
export function generateLinkBreakerWalletCenters(
  width: number,
  height: number,
  variant: LinkBreakerVariant,
  seed: number,
): readonly LinkBreakerWalletCenter[] {
  const count = variant === "hero" ? 4 : 3;
  const rnd = makeRnd(seed * 7919 + 137);
  const vaultR = Math.min(height * (variant === "hero" ? 0.34 : 0.35), width * 0.135);
  const walletR = Math.max(variant === "hero" ? 13 : 10, vaultR * (variant === "hero" ? 0.37 : 0.4));

  const xMin = width * 0.65 + walletR * 0.6;
  const xMax = Math.max(xMin + 12, width * 0.91 - walletR * 0.6);
  const yMin = Math.max(walletR + 8, height * 0.16);
  const yMax = Math.max(yMin + 12, height * 0.84);
  const bandH = (yMax - yMin) / count;

  const centers: LinkBreakerWalletCenter[] = [];
  // Shuffle vertical band assignment deterministically per seed so wallets visibly jump across strata
  const order = Array.from({ length: count }, (_, i) => i);
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    const tmp = order[i]!;
    order[i] = order[j]!;
    order[j] = tmp;
  }

  for (let idx = 0; idx < count; idx++) {
    const band = order[idx]!;
    // Alternate left/right sub-columns in the right half for organic constellation balance
    const colBias = (band + (seed % 2)) % 2 === 0 ? 0.24 : 0.76;
    const tx = cl(colBias + (rnd() - 0.5) * 0.36);
    const ty = (band + 0.26 + rnd() * 0.48) / count;
    let cx = xMin + tx * (xMax - xMin);
    let cy = yMin + ty * (yMax - yMin);

    // Ensure clean separation from previously placed wallets
    const minSep = walletR * 2.35;
    for (let attempt = 0; attempt < 10; attempt++) {
      let overlaps = false;
      for (const prev of centers) {
        if (Math.hypot(cx - prev.x, cy - prev.y) < minSep) {
          overlaps = true;
          break;
        }
      }
      if (!overlaps) break;
      cx = xMin + rnd() * (xMax - xMin);
      cy = yMin + band * bandH + (0.2 + rnd() * 0.6) * bandH;
    }

    centers.push({
      x: cx,
      y: cy,
      radius: walletR * (0.9 + rnd() * 0.18),
      driftPhase: rnd() * Math.PI * 2,
      driftAmpX: (variant === "hero" ? 3.2 : 2.2) * (0.7 + rnd() * 0.5),
      driftAmpY: (variant === "hero" ? 3.8 : 2.5) * (0.7 + rnd() * 0.5),
    });
  }

  return centers;
}

/**
 * Pure geometry generator for UNRLZD DotLinkBreaker:
 * - Left: dense top-left-lit halftone sphere (private funding vault)
 * - Center: sculpted vertical halftone privacy veil / lens
 * - Right: 3-4 independent fresh unlinkable wallet halftone clusters
 * Strictly zero connecting wires across the veil.
 */
export function generateLinkBreakerLayout(
  width: number,
  height: number,
  variant: LinkBreakerVariant,
  seed = 1,
): LinkBreakerLayout {
  const w = Math.max(160, width);
  const h = Math.max(96, height);
  const dots: LinkBreakerDot[] = [];

  // 1. Left Cluster — Private Funding Vault (dense spherical halftone mass)
  const vaultX = w * 0.2;
  const vaultY = h * 0.5;
  const vaultR = Math.min(h * (variant === "hero" ? 0.34 : 0.35), w * 0.135);
  const vaultPitch = variant === "hero" ? 6.0 : 5.2;

  for (let dy = -vaultR; dy <= vaultR; dy += vaultPitch) {
    for (let dx = -vaultR; dx <= vaultR; dx += vaultPitch) {
      const dist = Math.hypot(dx, dy);
      if (dist > vaultR) continue;
      const nx = dx / vaultR;
      const ny = dy / vaultR;
      const nz = Math.sqrt(Math.max(0, 1 - nx * nx - ny * ny));
      // Top-left studio key light matching UNRLZD monochrome share plates
      const diffuse = cl(-nx * 0.44 - ny * 0.48 + nz * 0.76);
      const spec = Math.pow(cl(-nx * 0.36 - ny * 0.42 + nz * 0.83), 4) * 0.24;
      const edgeSoft = cl((vaultR - dist) / (vaultPitch * 0.95));
      const lum = cl(0.16 + 0.72 * diffuse + spec);
      const r = vaultPitch * (0.19 + 0.25 * Math.sqrt(lum)) * (0.55 + 0.45 * edgeSoft);
      const alpha = (0.28 + 0.7 * lum) * (0.45 + 0.55 * edgeSoft);
      dots.push({
        x: vaultX + dx,
        y: vaultY + dy,
        r,
        baseAlpha: alpha,
        role: "vault",
        clusterIndex: -1,
        colIndex: 0,
        ny: (vaultY + dy) / h,
        phase: (dx * 0.08 + dy * 0.06) % (Math.PI * 2),
        localX: dx,
        localY: dy,
      });
    }
  }

  // 2. Center — Sculpted Vertical Halftone Privacy Veil / Lens
  const veilCenterX = w * 0.49;
  const veilCols = variant === "hero" ? 5 : 4;
  const veilColPitch = variant === "hero" ? 8.2 : 6.8;
  const veilRowPitch = variant === "hero" ? 7.2 : 6.2;
  const veilHalfW = ((veilCols - 1) * veilColPitch) / 2;
  const veilTop = h * 0.09;
  const veilBot = h * 0.91;
  const veilSpan = veilBot - veilTop;

  for (let ci = 0; ci < veilCols; ci++) {
    const colNorm = veilCols > 1 ? (ci / (veilCols - 1)) * 2 - 1 : 0; // -1..1
    const colWeight = Math.exp(-colNorm * colNorm * 1.15);
    const colX = veilCenterX + colNorm * veilHalfW;
    // Slight lens curvature along the vertical profile
    const rows = Math.max(8, Math.floor(veilSpan / veilRowPitch));
    const startY = (h - (rows - 1) * veilRowPitch) / 2;

    for (let ri = 0; ri < rows; ri++) {
      const y = startY + ri * veilRowPitch;
      const yn = ((y - h * 0.5) / (veilSpan * 0.5)); // -1..1
      const vEnvelope = Math.max(0, 1 - yn * yn * 0.88);
      if (vEnvelope < 0.08) continue;
      const lensOffsetX = colNorm * (1 - yn * yn) * (variant === "hero" ? 4.2 : 2.8);
      const r = veilRowPitch * (0.14 + 0.22 * colWeight * Math.sqrt(vEnvelope));
      const baseAlpha = (0.16 + 0.62 * colWeight) * (0.3 + 0.7 * vEnvelope);
      dots.push({
        x: colX + lensOffsetX,
        y,
        r,
        baseAlpha,
        role: "veil",
        clusterIndex: -1,
        colIndex: ci,
        ny: y / h,
        phase: ci * 0.82 + ri * 0.34,
        localX: lensOffsetX,
        localY: y - h * 0.5,
      });
    }
  }

  // 3. Right Side — Independent Fresh Unlinkable Wallets (W_0..W_n)
  const walletCenters = generateLinkBreakerWalletCenters(w, h, variant, seed);
  const walletPitch = variant === "hero" ? 5.2 : 4.5;

  walletCenters.forEach((wc, wi) => {
    const rad = wc.radius;
    for (let dy = -rad; dy <= rad; dy += walletPitch) {
      for (let dx = -rad; dx <= rad; dx += walletPitch) {
        const dist = Math.hypot(dx, dy);
        if (dist > rad) continue;
        const nx = dx / rad;
        const ny = dy / rad;
        const nz = Math.sqrt(Math.max(0, 1 - nx * nx - ny * ny));
        const diffuse = cl(-nx * 0.42 - ny * 0.45 + nz * 0.79);
        const edgeSoft = cl((rad - dist) / (walletPitch * 0.9));
        const lum = cl(0.24 + 0.72 * diffuse);
        const r = walletPitch * (0.18 + 0.24 * Math.sqrt(lum)) * (0.55 + 0.45 * edgeSoft);
        const alpha = (0.36 + 0.62 * lum) * (0.5 + 0.5 * edgeSoft);
        dots.push({
          x: wc.x + dx,
          y: wc.y + dy,
          r,
          baseAlpha: alpha,
          role: "wallet",
          clusterIndex: wi,
          colIndex: 0,
          ny: (wc.y + dy) / h,
          phase: wc.driftPhase + (dx + dy) * 0.08,
          localX: dx,
          localY: dy,
        });
      }
    }
  });

  return {
    width: w,
    height: h,
    vaultCenter: { x: vaultX, y: vaultY, radius: vaultR },
    veilBounds: {
      xMin: veilCenterX - veilHalfW - 5,
      xMax: veilCenterX + veilHalfW + 5,
      centerX: veilCenterX,
    },
    walletCenters,
    dots,
  };
}

interface LinkBreakerShockwave {
  readonly cx: number;
  readonly cy: number;
  readonly startMs: number;
  readonly maxRadius: number;
}

export function DotLinkBreaker(props: {
  readonly variant: LinkBreakerVariant;
  readonly className?: string;
}) {
  const { variant } = props;
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const seedRef = useRef(1);

  useEffect(() => {
    const cv = canvasRef.current;
    if (!cv) return;

    const reduced = isReducedMotion();
    let disposed = false;
    let isVisible = true;
    let rafId: number | null = null;
    let lastMs = performance.now();
    const mountMs = lastMs;

    let layout = generateLinkBreakerLayout(
      Math.max(160, cv.clientWidth || (variant === "hero" ? 540 : 280)),
      Math.max(96, cv.clientHeight || (variant === "hero" ? 168 : 122)),
      variant,
      seedRef.current,
    );

    // Live spring state per dot (displacement ox/oy + velocity vx/vy) & per wallet center
    let ox = new Float32Array(layout.dots.length);
    let oy = new Float32Array(layout.dots.length);
    let vx = new Float32Array(layout.dots.length);
    let vy = new Float32Array(layout.dots.length);
    let scatterX = new Float32Array(layout.dots.length);
    let scatterY = new Float32Array(layout.dots.length);
    let delays = new Float32Array(layout.dots.length);
    let liveWalletX = layout.walletCenters.map((c) => c.x);
    let liveWalletY = layout.walletCenters.map((c) => c.y);
    let targetWalletCenters = layout.walletCenters;

    const initDotArrays = (l: LinkBreakerLayout, keepWalletPos: boolean) => {
      const rnd = makeRnd(4219 + variant.length * 101);
      ox = new Float32Array(l.dots.length);
      oy = new Float32Array(l.dots.length);
      vx = new Float32Array(l.dots.length);
      vy = new Float32Array(l.dots.length);
      scatterX = new Float32Array(l.dots.length);
      scatterY = new Float32Array(l.dots.length);
      delays = new Float32Array(l.dots.length);
      for (let i = 0; i < l.dots.length; i++) {
        const d = l.dots[i]!;
        scatterX[i] = (rnd() - 0.5) * 42;
        scatterY[i] = (rnd() - 0.5) * 32;
        delays[i] = (d.x / Math.max(1, l.width)) * 0.22 + rnd() * 0.08;
      }
      if (!keepWalletPos || liveWalletX.length !== l.walletCenters.length) {
        liveWalletX = l.walletCenters.map((c) => c.x);
        liveWalletY = l.walletCenters.map((c) => c.y);
      }
      targetWalletCenters = l.walletCenters;
    };

    initDotArrays(layout, false);

    const pointer = {
      active: false,
      x: 0,
      y: 0,
      tx: 0,
      ty: 0,
      strength: 0,
      targetStrength: 0,
    };

    const waves: LinkBreakerShockwave[] = [];

    const drawFrame = (nowMs: number, dtSec: number) => {
      if (disposed) return;
      const W = Math.max(160, cv.clientWidth);
      const H = Math.max(96, cv.clientHeight);
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const targetW = Math.round(W * dpr);
      const targetH = Math.round(H * dpr);
      if (cv.width !== targetW || cv.height !== targetH) {
        cv.width = targetW;
        cv.height = targetH;
      }
      const ctx = cv.getContext("2d");
      if (!ctx) return;

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, W, H);

      const t = reduced ? 0 : (nowMs - mountMs) / 1000;
      const developP = reduced ? 9 : t;

      // Smooth pointer tracking
      const ptrEase = Math.min(1, dtSec * 14);
      pointer.x += (pointer.tx - pointer.x) * ptrEase;
      pointer.y += (pointer.ty - pointer.y) * ptrEase;
      pointer.strength += (pointer.targetStrength - pointer.strength) * Math.min(1, dtSec * 10);

      // Smoothly spring live wallet centers toward newly seeded coordinates
      const walletEase = reduced ? 1 : Math.min(1, dtSec * 6.5);
      for (let wi = 0; wi < targetWalletCenters.length; wi++) {
        const tc = targetWalletCenters[wi]!;
        liveWalletX[wi] = (liveWalletX[wi] ?? tc.x) + (tc.x - (liveWalletX[wi] ?? tc.x)) * walletEase;
        liveWalletY[wi] = (liveWalletY[wi] ?? tc.y) + (tc.y - (liveWalletY[wi] ?? tc.y)) * walletEase;
      }

      // Prune completed shockwaves
      const waveDurMs = 860;
      for (let i = waves.length - 1; i >= 0; i--) {
        if (nowMs - waves[i]!.startMs > waveDurMs) waves.splice(i, 1);
      }

      const buckets = createDotBuckets();

      // Subtle unified background halftone plate so the sculpture sits in real UNRLZD dot space
      const bgPitch = variant === "hero" ? 10 : 9;
      const bgHalf = bgPitch / 2;
      for (let py = bgHalf; py < H; py += bgPitch) {
        for (let px = bgHalf; px < W; px += bgPitch) {
          const ex = (px - W * 0.5) / (W * 0.48);
          const ey = (py - H * 0.5) / (H * 0.52);
          const ell = ex * ex + ey * ey;
          if (ell > 2.2) continue;
          const g = Math.exp(-ell * 1.15);
          let waveBoost = 0;
          if (!reduced && waves.length > 0) {
            for (const wv of waves) {
              const wp = cl((nowMs - wv.startMs) / waveDurMs);
              const front = eo(wp) * wv.maxRadius;
              const dist = Math.hypot(px - wv.cx, py - wv.cy);
              const band = Math.exp(-((dist - front) ** 2) / 260) * (1 - wp);
              waveBoost += band;
            }
          }
          const alpha = 0.045 * g + 0.12 * waveBoost;
          const r = bgPitch * (0.068 + 0.045 * g + 0.08 * waveBoost);
          buckets.put(px, py, r, alpha);
        }
      }

      const ptrRadius = Math.max(54, Math.min(W, H) * 0.44);
      const ptrActive = !reduced && pointer.strength > 0.01;
      const veilX = layout.veilBounds.centerX;
      const veilNearPtr = ptrActive && Math.abs(pointer.x - veilX) < ptrRadius * 1.15;

      const stiffness = 135;
      const damping = Math.exp(-9.5 * dtSec);

      for (let i = 0; i < layout.dots.length; i++) {
        const d = layout.dots[i]!;
        const q = reduced ? 1 : cl((developP - (delays[i] ?? 0)) / 0.46);
        if (q <= 0) continue;
        const e = eo(q);

        // Compute rest position (with gentle orbital drift for unlinkable right-side wallets)
        let restX = d.x;
        let restY = d.y;
        let rMod = 1;
        let aMod = 1;

        if (d.role === "vault") {
          const breath = reduced ? 0 : Math.sin(t * 1.35 + d.phase * 0.5) * 0.05;
          rMod = 1 + breath;
          aMod = 0.94 + breath * 1.1;
        } else if (d.role === "veil") {
          // Smooth vertical phase wave across the halftone privacy veil
          const wave = reduced ? 0 : Math.sin(d.ny * Math.PI * 2.8 - t * 2.0 + d.colIndex * 0.78);
          rMod = 0.86 + 0.24 * (0.5 + 0.5 * wave);
          aMod = 0.76 + 0.28 * (0.5 + 0.5 * wave);
        } else {
          // Independent fresh wallet cluster drifting smoothly without any link to the vault
          const wc = targetWalletCenters[d.clusterIndex];
          const wcx = liveWalletX[d.clusterIndex] ?? d.x - d.localX;
          const wcy = liveWalletY[d.clusterIndex] ?? d.y - d.localY;
          const driftX = !reduced && wc ? Math.sin(t * 0.85 + wc.driftPhase) * wc.driftAmpX : 0;
          const driftY = !reduced && wc ? Math.cos(t * 0.72 + wc.driftPhase * 1.3) * wc.driftAmpY : 0;
          restX = wcx + d.localX + driftX;
          restY = wcy + d.localY + driftY;
          const pulse = reduced ? 0 : Math.sin(t * 1.7 + d.clusterIndex * 1.45) * 0.07;
          rMod = 1 + pulse;
          aMod = 0.9 + pulse * 1.4;
        }

        // Interactive magnetic ripple / veil probe-scramble + click shockwave forces
        let curOx = ox[i] ?? 0;
        let curOy = oy[i] ?? 0;
        let curVx = vx[i] ?? 0;
        let curVy = vy[i] ?? 0;
        let extraAlpha = 0;
        let extraRadius = 0;

        if (!reduced) {
          let fx = -curOx * stiffness;
          let fy = -curOy * stiffness;

          if (ptrActive) {
            const dx = restX + curOx - pointer.x;
            const dy = restY + curOy - pointer.y;
            const dist = Math.hypot(dx, dy);
            if (dist < ptrRadius && dist > 0.001) {
              const falloff = (1 - dist / ptrRadius) ** 2 * pointer.strength;
              if (d.role === "veil") {
                // Tracker probe deflection: veil dots briskly scramble tangentially & repel
                const scramble = Math.sin(t * 14 + d.phase * 3.7 + dist * 0.14);
                const push = 1650 * falloff;
                fx += (dx / dist) * push + (-dy / dist) * scramble * 1150 * falloff;
                fy += (dy / dist) * push + (dx / dist) * scramble * 1150 * falloff;
                extraAlpha += 0.38 * falloff;
                extraRadius += 0.34 * falloff;
              } else {
                const push = (d.role === "wallet" ? 1120 : 920) * falloff;
                fx += (dx / dist) * push;
                fy += (dy / dist) * push;
                extraAlpha += 0.2 * falloff;
                extraRadius += 0.16 * falloff;
              }
            } else if (d.role === "veil" && veilNearPtr) {
              // Subtle sympathetically alerted ripple along the vertical veil column
              const vFall = Math.exp(-((restY - pointer.y) ** 2) / (ptrRadius * ptrRadius * 1.8)) * pointer.strength;
              extraAlpha += 0.14 * vFall;
            }
          }

          // Radial unlink shockwave impulse on click/tap
          for (const wv of waves) {
            const wp = cl((nowMs - wv.startMs) / waveDurMs);
            const front = eo(wp) * wv.maxRadius;
            const dx = restX - wv.cx;
            const dy = restY - wv.cy;
            const dist = Math.hypot(dx, dy);
            const band = Math.exp(-((dist - front) ** 2) / 340) * (1 - wp);
            if (band > 0.01) {
              const inv = dist > 0.001 ? 1 / dist : 0;
              const kick = 2200 * band;
              fx += dx * inv * kick;
              fy += dy * inv * kick;
              extraAlpha += 0.42 * band;
              extraRadius += 0.38 * band;
            }
          }

          curVx = (curVx + fx * dtSec) * damping;
          curVy = (curVy + fy * dtSec) * damping;
          curOx += curVx * dtSec;
          curOy += curVy * dtSec;

          // Keep displacement bounded so dots remain crisply inside the stage
          const maxDisp = d.role === "veil" ? 16 : 14;
          const dLen = Math.hypot(curOx, curOy);
          if (dLen > maxDisp) {
            const s = maxDisp / dLen;
            curOx *= s;
            curOy *= s;
          }
          ox[i] = curOx;
          oy[i] = curOy;
          vx[i] = curVx;
          vy[i] = curVy;
        }

        const drawX = restX + (scatterX[i] ?? 0) * (1 - e) + curOx;
        const drawY = restY + (scatterY[i] ?? 0) * (1 - e) + curOy;
        const drawR = d.r * (0.35 + 0.65 * e) * (rMod + extraRadius);
        const drawA = cl(d.baseAlpha * q * aMod + extraAlpha);
        buckets.put(drawX, drawY, drawR, drawA);
      }

      buckets.fill(ctx);
    };

    const tick = (nowMs: number) => {
      rafId = null;
      if (disposed || !isVisible || document.hidden) return;
      const dtSec = Math.min(0.05, Math.max(0.001, (nowMs - lastMs) / 1000));
      lastMs = nowMs;
      drawFrame(nowMs, dtSec);
      if (!reduced) {
        rafId = window.requestAnimationFrame(tick);
      }
    };

    const startLoop = () => {
      if (disposed || reduced || !isVisible || document.hidden) return;
      if (rafId === null) {
        lastMs = performance.now();
        rafId = window.requestAnimationFrame(tick);
      }
    };

    const stopLoop = () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
    };

    const triggerShockwave = (localX: number, localY: number) => {
      const W = Math.max(160, cv.clientWidth);
      const H = Math.max(96, cv.clientHeight);
      seedRef.current += 1;
      const nextCenters = generateLinkBreakerWalletCenters(W, H, variant, seedRef.current);
      targetWalletCenters = nextCenters;
      if (reduced) {
        liveWalletX = nextCenters.map((c) => c.x);
        liveWalletY = nextCenters.map((c) => c.y);
        drawFrame(performance.now(), 0.016);
        return;
      }
      waves.push({
        cx: localX,
        cy: localY,
        startMs: performance.now(),
        maxRadius: Math.hypot(W, H) * 0.95,
      });
      if (waves.length > 4) waves.shift();
      startLoop();
    };

    const onPointerMove = (e: PointerEvent) => {
      if (reduced) return;
      const rect = cv.getBoundingClientRect();
      const lx = e.clientX - rect.left;
      const ly = e.clientY - rect.top;
      if (!pointer.active) {
        pointer.x = lx;
        pointer.y = ly;
        pointer.active = true;
      }
      pointer.tx = lx;
      pointer.ty = ly;
      pointer.targetStrength = 1;
      startLoop();
    };

    const onPointerLeave = () => {
      pointer.targetStrength = 0;
    };

    const onClick = (e: MouseEvent) => {
      const rect = cv.getBoundingClientRect();
      triggerShockwave(e.clientX - rect.left, e.clientY - rect.top);
    };

    const onVisibility = () => {
      if (document.hidden) stopLoop();
      else startLoop();
    };

    const ro =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            const nw = Math.max(160, cv.clientWidth);
            const nh = Math.max(96, cv.clientHeight);
            if (Math.abs(nw - layout.width) > 2 || Math.abs(nh - layout.height) > 2) {
              layout = generateLinkBreakerLayout(nw, nh, variant, seedRef.current);
              initDotArrays(layout, false);
            }
            drawFrame(performance.now(), 0.016);
          })
        : null;
    ro?.observe(cv);

    const io =
      typeof IntersectionObserver !== "undefined"
        ? new IntersectionObserver(
            (entries) => {
              const visible = entries.some((entry) => entry.isIntersecting);
              isVisible = visible;
              if (visible) startLoop();
              else stopLoop();
            },
            { threshold: 0.02 },
          )
        : null;
    io?.observe(cv);

    cv.addEventListener("pointermove", onPointerMove, { passive: true });
    cv.addEventListener("pointerleave", onPointerLeave, { passive: true });
    cv.addEventListener("click", onClick);
    window.addEventListener("blur", onPointerLeave);
    document.addEventListener("visibilitychange", onVisibility);

    drawFrame(performance.now(), 0.016);
    if (!reduced) startLoop();

    return () => {
      disposed = true;
      stopLoop();
      ro?.disconnect();
      io?.disconnect();
      cv.removeEventListener("pointermove", onPointerMove);
      cv.removeEventListener("pointerleave", onPointerLeave);
      cv.removeEventListener("click", onClick);
      window.removeEventListener("blur", onPointerLeave);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [variant]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className={`unrlzd-link-breaker is-${variant}${props.className ? ` ${props.className}` : ""}`}
    />
  );
}

/* ============================================================================
 * 2. InteractiveNearDots — Living Canonical NEAR Infinity Halftone Sculpture
 * ============================================================================ */

export interface NearDevelopDot {
  readonly x: number;
  readonly y: number;
  readonly r: number;
  readonly a: number;
  readonly sx: number;
  readonly sy: number;
  readonly dl: number;
}

/**
 * Prepares canonical `near-dots.svg` circles with deterministic scatter origins
 * and radial develop delays matching `apps/terminal/src/crates/card/halftone.ts`.
 */
export function buildNearDevelopDots(
  circles: readonly NearDotCircle[],
  size: number,
  padding = 22,
): readonly NearDevelopDot[] {
  const scale = size / NEAR_DOTS_VIEWBOX;
  const center = padding + size / 2;
  const rnd = makeRnd(90210);
  return circles.map((c) => {
    const x = padding + c.cx * scale;
    const y = padding + c.cy * scale;
    const distNorm = Math.hypot(x - center, y - center) / Math.max(1, size);
    return {
      x,
      y,
      r: c.r * scale,
      a: c.a,
      sx: x + (rnd() - 0.5) * size * 0.78,
      sy: y + (rnd() - 0.5) * size * 0.78,
      dl: distNorm * 0.3 + rnd() * 0.08,
    };
  });
}

/**
 * Evaluates a single NEAR dot at develop progress `p` seconds (faithful to `halftone.ts` `paint(p)`).
 */
export function evaluateNearDevelopDot(d: NearDevelopDot, p: number): {
  readonly x: number;
  readonly y: number;
  readonly r: number;
  readonly a: number;
  readonly settled: boolean;
} {
  const q = cl((p - d.dl) / 0.52);
  const e = eo(q);
  return {
    x: d.sx + (d.x - d.sx) * e,
    y: d.sy + (d.y - d.sy) * e,
    r: d.r * (0.35 + 0.65 * e),
    a: d.a * q,
    settled: q >= 1,
  };
}

interface NearClearingPulse {
  readonly cx: number;
  readonly cy: number;
  readonly startMs: number;
  readonly maxRadius: number;
}

export function InteractiveNearDots(props: {
  readonly size?: number;
  readonly showPlate?: boolean;
  readonly className?: string;
}) {
  const size = props.size ?? 148;
  const showPlate = props.showPlate ?? true;
  const padding = size < 120 ? 12 : 22;
  const frameSize = size + padding * 2;
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const cv = canvasRef.current;
    if (!cv) return;

    const reduced = isReducedMotion();
    let disposed = false;
    let isVisible = true;
    let rafId: number | null = null;
    const mountMs = performance.now();
    let lastMs = mountMs;

    let currentFrame = Math.max(84, cv.clientWidth || frameSize);
    let currentSize = Math.max(56, currentFrame - padding * 2);
    let dots = buildNearDevelopDots(NEAR_DOTS_GEOMETRY, currentSize, (currentFrame - currentSize) / 2);

    let ox = new Float32Array(dots.length);
    let oy = new Float32Array(dots.length);
    let vx = new Float32Array(dots.length);
    let vy = new Float32Array(dots.length);

    const pointer = {
      active: false,
      x: currentFrame / 2,
      y: currentFrame / 2,
      tx: currentFrame / 2,
      ty: currentFrame / 2,
      strength: 0,
      targetStrength: 0,
    };

    const pulses: NearClearingPulse[] = [];

    const drawFrame = (nowMs: number, dtSec: number) => {
      if (disposed) return;
      const W = Math.max(84, cv.clientWidth || frameSize);
      const H = Math.max(84, cv.clientHeight || frameSize);
      const dim = Math.min(W, H);
      if (Math.abs(dim - currentFrame) > 2) {
        currentFrame = dim;
        currentSize = Math.max(56, dim - Math.round(dim * 0.22));
        dots = buildNearDevelopDots(NEAR_DOTS_GEOMETRY, currentSize, (dim - currentSize) / 2);
        ox = new Float32Array(dots.length);
        oy = new Float32Array(dots.length);
        vx = new Float32Array(dots.length);
        vy = new Float32Array(dots.length);
      }

      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const targetW = Math.round(W * dpr);
      const targetH = Math.round(H * dpr);
      if (cv.width !== targetW || cv.height !== targetH) {
        cv.width = targetW;
        cv.height = targetH;
      }
      const ctx = cv.getContext("2d");
      if (!ctx) return;

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, W, H);

      const t = reduced ? 9 : (nowMs - mountMs) / 1000;
      const ptrEase = Math.min(1, dtSec * 15);
      pointer.x += (pointer.tx - pointer.x) * ptrEase;
      pointer.y += (pointer.ty - pointer.y) * ptrEase;
      pointer.strength += (pointer.targetStrength - pointer.strength) * Math.min(1, dtSec * 10);

      const pulseDurMs = 720;
      for (let i = pulses.length - 1; i >= 0; i--) {
        if (nowMs - pulses[i]!.startMs > pulseDurMs) pulses.splice(i, 1);
      }

      const buckets = createDotBuckets();
      const influenceR = currentSize * 0.31;
      const ptrActive = !reduced && pointer.strength > 0.01;
      const stiffness = 170;
      const damping = Math.exp(-10.5 * dtSec);

      for (let i = 0; i < dots.length; i++) {
        const d = dots[i]!;
        const dev = evaluateNearDevelopDot(d, t);
        if (dev.a <= 0.01) continue;

        let curOx = ox[i] ?? 0;
        let curOy = oy[i] ?? 0;
        let curVx = vx[i] ?? 0;
        let curVy = vy[i] ?? 0;
        let extraAlpha = 0;
        let extraR = 0;

        if (!reduced) {
          let fx = -curOx * stiffness;
          let fy = -curOy * stiffness;

          if (ptrActive) {
            const dx = dev.x + curOx - pointer.x;
            const dy = dev.y + curOy - pointer.y;
            const dist = Math.hypot(dx, dy);
            if (dist < influenceR && dist > 0.001) {
              const falloff = (1 - dist / influenceR) ** 2 * pointer.strength;
              const push = 2400 * falloff;
              // Radial parting + subtle tangential swirl
              fx += (dx / dist) * push - (dy / dist) * 260 * falloff;
              fy += (dy / dist) * push + (dx / dist) * 260 * falloff;
              extraAlpha += 0.28 * falloff;
              extraR += 0.18 * falloff;
            }
          }

          for (const pl of pulses) {
            const wp = cl((nowMs - pl.startMs) / pulseDurMs);
            const front = eo(wp) * pl.maxRadius;
            const dx = dev.x - pl.cx;
            const dy = dev.y - pl.cy;
            const dist = Math.hypot(dx, dy);
            const band = Math.exp(-((dist - front) ** 2) / 260) * (1 - wp);
            if (band > 0.01) {
              const inv = dist > 0.001 ? 1 / dist : 0;
              const kick = 3100 * band;
              fx += dx * inv * kick;
              fy += dy * inv * kick;
              extraAlpha += 0.45 * band;
              extraR += 0.36 * band;
            }
          }

          curVx = (curVx + fx * dtSec) * damping;
          curVy = (curVy + fy * dtSec) * damping;
          curOx += curVx * dtSec;
          curOy += curVy * dtSec;

          const maxDisp = currentSize * 0.16;
          const dLen = Math.hypot(curOx, curOy);
          if (dLen > maxDisp) {
            const s = maxDisp / dLen;
            curOx *= s;
            curOy *= s;
          }
          ox[i] = curOx;
          oy[i] = curOy;
          vx[i] = curVx;
          vy[i] = curVy;
        }

        // Subtle diagonal luminance wave once settled
        const nx = d.x / Math.max(1, W);
        const ny = d.y / Math.max(1, H);
        const diagWave = !reduced && dev.settled ? Math.sin((nx + ny) * 3.8 - t * 1.45) : 0;
        const drawR = dev.r * (1 + 0.048 * diagWave + extraR);
        const drawA = cl(dev.a * (0.92 + 0.11 * diagWave) + extraAlpha);
        buckets.put(dev.x + curOx, dev.y + curOy, drawR, drawA);
      }

      buckets.fill(ctx);
    };

    const tick = (nowMs: number) => {
      rafId = null;
      if (disposed || !isVisible || document.hidden) return;
      const dtSec = Math.min(0.05, Math.max(0.001, (nowMs - lastMs) / 1000));
      lastMs = nowMs;
      drawFrame(nowMs, dtSec);
      if (!reduced) {
        rafId = window.requestAnimationFrame(tick);
      }
    };

    const startLoop = () => {
      if (disposed || reduced || !isVisible || document.hidden) return;
      if (rafId === null) {
        lastMs = performance.now();
        rafId = window.requestAnimationFrame(tick);
      }
    };

    const stopLoop = () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
    };

    const firePulse = (lx: number, ly: number) => {
      if (reduced) return;
      pulses.push({
        cx: lx,
        cy: ly,
        startMs: performance.now(),
        maxRadius: Math.hypot(cv.clientWidth || frameSize, cv.clientHeight || frameSize) * 0.9,
      });
      if (pulses.length > 4) pulses.shift();
      startLoop();
    };

    const onPointerMove = (e: PointerEvent) => {
      if (reduced) return;
      const rect = cv.getBoundingClientRect();
      const lx = e.clientX - rect.left;
      const ly = e.clientY - rect.top;
      if (!pointer.active) {
        pointer.x = lx;
        pointer.y = ly;
        pointer.active = true;
      }
      pointer.tx = lx;
      pointer.ty = ly;
      pointer.targetStrength = 1;
      startLoop();
    };

    const onPointerLeave = () => {
      pointer.targetStrength = 0;
    };

    const onClick = (e: MouseEvent) => {
      const rect = cv.getBoundingClientRect();
      firePulse(e.clientX - rect.left, e.clientY - rect.top);
    };

    const onVisibility = () => {
      if (document.hidden) stopLoop();
      else startLoop();
    };

    const ro =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            drawFrame(performance.now(), 0.016);
          })
        : null;
    ro?.observe(cv);

    const io =
      typeof IntersectionObserver !== "undefined"
        ? new IntersectionObserver(
            (entries) => {
              const visible = entries.some((entry) => entry.isIntersecting);
              isVisible = visible;
              if (visible) startLoop();
              else stopLoop();
            },
            { threshold: 0.02 },
          )
        : null;
    io?.observe(cv);

    cv.addEventListener("pointermove", onPointerMove, { passive: true });
    cv.addEventListener("pointerleave", onPointerLeave, { passive: true });
    cv.addEventListener("click", onClick);
    window.addEventListener("blur", onPointerLeave);
    document.addEventListener("visibilitychange", onVisibility);

    drawFrame(performance.now(), 0.016);
    if (!reduced) startLoop();

    return () => {
      disposed = true;
      stopLoop();
      ro?.disconnect();
      io?.disconnect();
      cv.removeEventListener("pointermove", onPointerMove);
      cv.removeEventListener("pointerleave", onPointerLeave);
      cv.removeEventListener("click", onClick);
      window.removeEventListener("blur", onPointerLeave);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [frameSize]);

  return (
    <div
      className={`unrlzd-near-sculpture${props.className ? ` ${props.className}` : ""}`}
      style={{ width: frameSize, height: frameSize }}
    >
      {showPlate && (
        <HalftoneDotField
          variant="plate"
          focalX={0.5}
          focalY={0.5}
          pitch={9}
          opacity={0.72}
          className="unrlzd-near-sculpture-plate"
        />
      )}
      <div className="unrlzd-near-sculpture-vignette" aria-hidden="true" />
      <canvas
        ref={canvasRef}
        aria-hidden="true"
        className="unrlzd-near-sculpture-canvas"
      />
    </div>
  );
}

/* ============================================================================
 * 3. DotEnclaveRing — Concentric Halftone Aperture for Intel TDX Enclave
 * ============================================================================ */

export interface EnclaveDot {
  readonly cx: number;
  readonly cy: number;
  readonly r: number;
  readonly o: number;
}

export interface EnclaveRingGeometry {
  readonly outer: readonly EnclaveDot[];
  readonly inner: readonly EnclaveDot[];
  readonly core: EnclaveDot;
}

/**
 * Pure geometry generator for the Intel TDX enclave aperture:
 * 16 graduated outer halftone dots + 8 inner shielded dots + central core dot.
 */
export function generateEnclaveRingGeometry(size: number): EnclaveRingGeometry {
  const outerCount = 16;
  const innerCount = 8;
  const rOuter = size * 0.4;
  const rInner = size * 0.23;

  const outer: EnclaveDot[] = [];
  for (let i = 0; i < outerCount; i++) {
    const theta = (i / outerCount) * Math.PI * 2 - Math.PI / 2;
    const cx = Math.cos(theta) * rOuter;
    const cy = Math.sin(theta) * rOuter;
    // Top-left halftone directional graduation + cardinal aperture cadence
    const light = 0.5 + 0.5 * Math.cos(theta + Math.PI * 0.72);
    const cardinal = i % 4 === 0 ? 1 : 0.78;
    outer.push({
      cx,
      cy,
      r: size * (0.032 + 0.018 * light * cardinal),
      o: 0.34 + 0.62 * light,
    });
  }

  const inner: EnclaveDot[] = [];
  for (let i = 0; i < innerCount; i++) {
    const theta = (i / innerCount) * Math.PI * 2 - Math.PI / 2;
    const cx = Math.cos(theta) * rInner;
    const cy = Math.sin(theta) * rInner;
    const light = 0.5 + 0.5 * Math.cos(theta + Math.PI * 0.72);
    inner.push({
      cx,
      cy,
      r: size * (0.034 + 0.012 * light),
      o: 0.52 + 0.44 * light,
    });
  }

  return {
    outer,
    inner,
    core: { cx: 0, cy: 0, r: size * 0.072, o: 0.96 },
  };
}

export function DotEnclaveRing(props: {
  readonly size?: number;
  readonly className?: string;
}) {
  const size = props.size ?? 44;
  const half = size / 2;
  const geo = useMemo(() => generateEnclaveRingGeometry(size), [size]);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const outerRef = useRef<SVGGElement | null>(null);
  const innerRef = useRef<SVGGElement | null>(null);
  const coreRef = useRef<SVGCircleElement | null>(null);
  const hoveredRef = useRef(false);
  const pulseRef = useRef(0);
  const [lockedVisual, setLockedVisual] = useState(false);

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;

    const reduced = isReducedMotion();
    if (reduced) return;

    let disposed = false;
    let isVisible = true;
    let rafId: number | null = null;
    let lastMs = performance.now();

    let outerDeg = 0;
    let innerDeg = 0;
    let lockAmount = 0; // 0 = idle counter-rotation, 1 = aligned + pulsed inward

    const applyTransforms = () => {
      const pulseKick = pulseRef.current;
      const outerScale = 1 - 0.08 * lockAmount - 0.1 * pulseKick;
      const innerScale = 1 - 0.14 * lockAmount - 0.16 * pulseKick;
      const coreScale = 1 + 0.16 * lockAmount + 0.28 * pulseKick;

      outerRef.current?.setAttribute(
        "transform",
        `rotate(${outerDeg.toFixed(2)}) scale(${outerScale.toFixed(3)})`,
      );
      innerRef.current?.setAttribute(
        "transform",
        `rotate(${innerDeg.toFixed(2)}) scale(${innerScale.toFixed(3)})`,
      );
      coreRef.current?.setAttribute("transform", `scale(${coreScale.toFixed(3)})`);
    };

    const tick = (nowMs: number) => {
      rafId = null;
      if (disposed || !isVisible || document.hidden) return;
      const dt = Math.min(0.05, Math.max(0.001, (nowMs - lastMs) / 1000));
      lastMs = nowMs;

      const targetLock = hoveredRef.current ? 1 : 0;
      lockAmount += (targetLock - lockAmount) * Math.min(1, dt * 9.5);
      pulseRef.current = Math.max(0, pulseRef.current - dt * 2.8);

      if (hoveredRef.current || pulseRef.current > 0.05) {
        // Briskly align both rings to the nearest 45-deg cryptographic lock step
        const snapOuter = Math.round(outerDeg / 45) * 45;
        const snapInner = Math.round(innerDeg / 45) * 45;
        const alignEase = Math.min(1, dt * 11);
        outerDeg += (snapOuter - outerDeg) * alignEase;
        innerDeg += (snapInner - innerDeg) * alignEase;
      } else {
        outerDeg = (outerDeg + 18 * dt) % 360;
        innerDeg = (innerDeg - 26 * dt) % 360;
      }

      applyTransforms();
      rafId = window.requestAnimationFrame(tick);
    };

    const startLoop = () => {
      if (disposed || !isVisible || document.hidden) return;
      if (rafId === null) {
        lastMs = performance.now();
        rafId = window.requestAnimationFrame(tick);
      }
    };

    const stopLoop = () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
    };

    const onVisibility = () => {
      if (document.hidden) stopLoop();
      else startLoop();
    };

    const onBlur = () => {
      hoveredRef.current = false;
      setLockedVisual(false);
    };

    const io =
      typeof IntersectionObserver !== "undefined"
        ? new IntersectionObserver(
            (entries) => {
              const visible = entries.some((entry) => entry.isIntersecting);
              isVisible = visible;
              if (visible) startLoop();
              else stopLoop();
            },
            { threshold: 0.02 },
          )
        : null;
    io?.observe(svg);

    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("blur", onBlur);
    startLoop();

    return () => {
      disposed = true;
      stopLoop();
      io?.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  return (
    <svg
      ref={svgRef}
      width={size}
      height={size}
      viewBox={`${-half} ${-half} ${size} ${size}`}
      className={`unrlzd-enclave-ring${lockedVisual ? " is-locked" : ""}${props.className ? ` ${props.className}` : ""}`}
      aria-hidden="true"
      onPointerEnter={() => {
        hoveredRef.current = true;
        setLockedVisual(true);
      }}
      onPointerLeave={() => {
        hoveredRef.current = false;
        setLockedVisual(false);
      }}
      onClick={() => {
        pulseRef.current = 1;
      }}
    >
      <g ref={outerRef}>
        {geo.outer.map((d, i) => (
          <circle
            key={`o-${i}`}
            cx={d.cx.toFixed(2)}
            cy={d.cy.toFixed(2)}
            r={d.r.toFixed(2)}
            fill={PAPER_HEX}
            fillOpacity={d.o.toFixed(3)}
          />
        ))}
      </g>
      <g ref={innerRef}>
        {geo.inner.map((d, i) => (
          <circle
            key={`i-${i}`}
            cx={d.cx.toFixed(2)}
            cy={d.cy.toFixed(2)}
            r={d.r.toFixed(2)}
            fill={PAPER_HEX}
            fillOpacity={d.o.toFixed(3)}
          />
        ))}
      </g>
      <circle
        ref={coreRef}
        cx="0"
        cy="0"
        r={geo.core.r.toFixed(2)}
        fill={PAPER_HEX}
        fillOpacity={geo.core.o.toFixed(3)}
      />
    </svg>
  );
}

/* ============================================================================
 * 4. HalftoneDotField — Living Gate & Architectural Plate Halftone Lattice
 * ============================================================================ */

export type HalftoneVariant = "gate" | "corner" | "header" | "plate";

export interface HalftoneSample {
  readonly r: number;
  readonly alpha: number;
}

/**
 * Pure monochrome luminance-weighted halftone dot math inspired by UNRLZD share plates (`plate.ts`):
 * uniform pitch, elliptical Gaussian light, concentric gate breathing/pulse, and subtle plate sweep.
 */
export function sampleHalftoneDot(args: {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly pitch: number;
  readonly variant: HalftoneVariant;
  readonly focalX: number;
  readonly focalY: number;
  readonly opacity: number;
  readonly pointerX?: number | null;
  readonly pointerY?: number | null;
  readonly pointerStrength?: number;
  readonly time?: number;
  readonly pulseProgress?: number;
}): HalftoneSample {
  const { x, y, w, h, pitch, variant, focalX, focalY, opacity } = args;
  const fx = w * focalX;
  const fy = h * focalY;
  const dx = x - fx;
  const dy = y - fy;
  const time = args.time ?? 0;

  let alpha = 0;
  let radius = 0;

  if (variant === "gate") {
    const rx = Math.max(240, w * 0.36);
    const ry = Math.max(175, h * 0.31);
    const ell = (dx * dx) / (rx * rx) + (dy * dy) / (ry * ry);
    const g = Math.exp(-ell);
    const outerMask = Math.exp(-ell * 0.48);
    // Soft quiet pocket immediately behind the central wordmark/subhead so text & fine dot-logo stay razor sharp
    const textPocket =
      1 - 0.42 * Math.exp(-((dx * dx) / (230 * 230) + ((dy + 16) * (dy + 16)) / (115 * 115)));

    let boost = 0;
    if (args.pointerX != null && args.pointerY != null && (args.pointerStrength ?? 0) > 0.005) {
      const pdx = x - args.pointerX;
      const pdy = y - args.pointerY;
      boost = (args.pointerStrength ?? 0) * Math.exp(-(pdx * pdx + pdy * pdy) / (145 * 145));
    }

    // Slow whisper-subtle concentric breathing wave radiating from behind $UNRLZD
    const radialDist = Math.sqrt(ell);
    const breathWave = time > 0 ? (0.5 + 0.5 * Math.sin(radialDist * 4.8 - time * 1.15)) * g * 0.24 : 0;

    // Optional radial focus/submit pulse wave
    let pulseWave = 0;
    const pp = args.pulseProgress;
    if (pp !== undefined && pp > 0 && pp < 1) {
      const front = eo(pp) * 2.15;
      pulseWave = Math.exp(-((radialDist - front) ** 2) / 0.036) * (1 - pp);
    }

    const lum = Math.min(1, g + boost * 0.55 + breathWave * 0.35 + pulseWave * 0.48);
    alpha =
      ((0.01 + 0.135 * g + 0.034 * breathWave) * textPocket + 0.14 * boost + 0.13 * pulseWave) *
      outerMask *
      opacity;
    radius = pitch * (0.065 + 0.088 * lum);
  } else if (variant === "corner") {
    const rad = Math.max(130, Math.min(w, h) * 0.54);
    const g = Math.exp(-(dx * dx + dy * dy) / (rad * rad));
    alpha = g * Math.min(0.11, opacity);
    radius = pitch * (0.06 + 0.085 * g);
  } else if (variant === "header") {
    const rx = Math.max(190, w * 0.4);
    const ry = Math.max(120, h * 0.62);
    const g = Math.exp(-((dx * dx) / (rx * rx) + (dy * dy) / (ry * ry)));
    const nx = w > 0 ? x / w : 0;
    const quiet = 0.2 + 0.8 * Math.min(1, Math.max(0, (nx - 0.24) / 0.46));
    alpha = (0.015 + 0.145 * g) * quiet * opacity;
    radius = pitch * (0.062 + 0.088 * g);
  } else {
    // "plate": architectural schematic backdrop — soft focal lift + whisper-subtle L->R sweep (<= 0.14 alpha)
    const rx = Math.max(240, w * 0.36);
    const ry = Math.max(120, h * 0.68);
    const g = Math.exp(-((dx * dx) / (rx * rx) + (dy * dy) / (ry * ry)));
    const nx = w > 0 ? x / w : 0;
    let sweep = 0;
    if (time > 0) {
      const sweepPos = ((time * 0.12) % 1.44) - 0.22;
      sweep = Math.exp(-((nx - sweepPos) ** 2) / 0.024);
    }
    alpha = Math.min(0.14, (0.028 + 0.088 * g + 0.032 * sweep) * opacity);
    radius = pitch * (0.062 + 0.078 * g + 0.024 * sweep);
  }

  return { r: radius, alpha };
}

const DEFAULT_PITCH: Record<HalftoneVariant, number> = {
  gate: 10,
  corner: 9,
  header: 9,
  plate: 10,
};

const DEFAULT_FOCAL: Record<HalftoneVariant, readonly [number, number]> = {
  gate: [0.5, 0.44],
  corner: [0.92, 0.88],
  header: [0.8, 0.48],
  plate: [0.37, 0.5],
};

export function HalftoneDotField(props: {
  readonly variant?: HalftoneVariant;
  readonly interactive?: boolean;
  readonly pulseKey?: number;
  readonly focalX?: number;
  readonly focalY?: number;
  readonly pitch?: number;
  readonly opacity?: number;
  readonly className?: string;
}) {
  const variant = props.variant ?? "plate";
  const interactive = Boolean(props.interactive && variant === "gate");
  const pitch = props.pitch ?? DEFAULT_PITCH[variant];
  const [defFx, defFy] = DEFAULT_FOCAL[variant];
  const focalX = props.focalX ?? defFx;
  const focalY = props.focalY ?? defFy;
  const opacity = props.opacity ?? (variant === "corner" ? 0.13 : 1);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const pulseStartRef = useRef<number | null>(null);
  const prevPulseKeyRef = useRef<number | undefined>(props.pulseKey);

  useEffect(() => {
    if (props.pulseKey !== undefined && props.pulseKey !== prevPulseKeyRef.current) {
      prevPulseKeyRef.current = props.pulseKey;
      if (variant === "gate" && !isReducedMotion()) {
        pulseStartRef.current = performance.now();
      }
    }
  }, [props.pulseKey, variant]);

  useEffect(() => {
    const cv = canvasRef.current;
    if (!cv) return;

    const reducedMotion = isReducedMotion();
    // Only the Access Gate animates (ambient breathing + interactive pointer/pulse).
    // Plate, header, and corner variants render once statically on mount/resize.
    const shouldAnimate = !reducedMotion && variant === "gate";

    let rafId: number | null = null;
    let disposed = false;
    let isVisible = true;
    const startMs = performance.now();
    let lastTickMs = startMs;
    let lastDrawMs = 0;

    const pointer = {
      active: false,
      tx: 0,
      ty: 0,
      x: 0,
      y: 0,
      strength: 0,
      targetStrength: 0,
    };

    const draw = (nowMs: number) => {
      if (disposed) return;
      const W = Math.max(1, cv.clientWidth);
      const H = Math.max(1, cv.clientHeight);
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const targetW = Math.round(W * dpr);
      const targetH = Math.round(H * dpr);
      if (cv.width !== targetW || cv.height !== targetH) {
        cv.width = targetW;
        cv.height = targetH;
      }
      const ctx = cv.getContext("2d");
      if (!ctx) return;

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, W, H);

      const buckets = createDotBuckets();
      const half = pitch / 2;
      const pActive = interactive && !reducedMotion && pointer.strength > 0.006;
      const timeSec = shouldAnimate ? (nowMs - startMs) / 1000 : 0;

      let pulseProgress: number | undefined;
      if (variant === "gate" && pulseStartRef.current !== null && !reducedMotion) {
        const elapsed = (nowMs - pulseStartRef.current) / 920;
        if (elapsed >= 1) {
          pulseStartRef.current = null;
        } else if (elapsed > 0) {
          pulseProgress = elapsed;
        }
      }

      for (let py = half; py < H; py += pitch) {
        for (let px = half; px < W; px += pitch) {
          const s = sampleHalftoneDot({
            x: px,
            y: py,
            w: W,
            h: H,
            pitch,
            variant,
            focalX,
            focalY,
            opacity,
            pointerX: pActive ? pointer.x : null,
            pointerY: pActive ? pointer.y : null,
            pointerStrength: pActive ? pointer.strength : 0,
            time: timeSec,
            pulseProgress,
          });
          buckets.put(px, py, s.r, s.alpha);
        }
      }

      buckets.fill(ctx);
    };

    const tick = (nowMs: number) => {
      rafId = null;
      if (disposed || !isVisible || document.hidden) return;
      const dtSec = Math.min(0.05, Math.max(0.001, (nowMs - lastTickMs) / 1000));
      lastTickMs = nowMs;

      // Frame-rate independent pointer easing (~0.10 per 16.67ms frame on 60Hz & 120Hz alike)
      const ease = 1 - Math.exp(-6.2 * dtSec);
      pointer.x += (pointer.tx - pointer.x) * ease;
      pointer.y += (pointer.ty - pointer.y) * ease;
      pointer.strength += (pointer.targetStrength - pointer.strength) * ease;

      const pointerMoving =
        Math.abs(pointer.tx - pointer.x) + Math.abs(pointer.ty - pointer.y) > 0.6 ||
        Math.abs(pointer.targetStrength - pointer.strength) > 0.008;
      const pulseActive = pulseStartRef.current !== null;
      // Throttle ambient gate breathing to ~24fps (40ms) when idle; responsive during pointer/pulse
      const minIntervalMs = pointerMoving || pulseActive ? 16 : 40;

      if (nowMs - lastDrawMs >= minIntervalMs) {
        lastDrawMs = nowMs;
        draw(nowMs);
      }
      if (shouldAnimate) {
        rafId = window.requestAnimationFrame(tick);
      }
    };

    const startLoop = () => {
      if (disposed || !shouldAnimate || !isVisible || document.hidden) return;
      if (rafId === null) {
        lastTickMs = performance.now();
        rafId = window.requestAnimationFrame(tick);
      }
    };

    const stopLoop = () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
    };

    lastDrawMs = performance.now();
    draw(lastDrawMs);
    if (shouldAnimate) startLoop();

    const ro =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            lastDrawMs = performance.now();
            draw(lastDrawMs);
          })
        : null;
    ro?.observe(cv);

    const io =
      shouldAnimate && typeof IntersectionObserver !== "undefined"
        ? new IntersectionObserver(
            (entries) => {
              const visible = entries.some((entry) => entry.isIntersecting);
              isVisible = visible;
              if (visible) startLoop();
              else stopLoop();
            },
            { threshold: 0.01 },
          )
        : null;
    io?.observe(cv);

    const onPointerMove = (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      const rect = cv.getBoundingClientRect();
      const lx = e.clientX - rect.left;
      const ly = e.clientY - rect.top;
      if (!pointer.active) {
        pointer.x = lx;
        pointer.y = ly;
        pointer.active = true;
      }
      pointer.tx = lx;
      pointer.ty = ly;
      pointer.targetStrength = 1;
      startLoop();
    };

    const onPointerLeave = () => {
      pointer.targetStrength = 0;
    };

    const onVisibility = () => {
      if (document.hidden) stopLoop();
      else startLoop();
    };

    const docEl = document.documentElement;
    if (interactive && !reducedMotion) {
      window.addEventListener("pointermove", onPointerMove, { passive: true });
      docEl.addEventListener("pointerleave", onPointerLeave, { passive: true });
      window.addEventListener("blur", onPointerLeave);
    }
    if (shouldAnimate) {
      document.addEventListener("visibilitychange", onVisibility);
    }

    return () => {
      disposed = true;
      stopLoop();
      ro?.disconnect();
      io?.disconnect();
      if (interactive && !reducedMotion) {
        window.removeEventListener("pointermove", onPointerMove);
        docEl.removeEventListener("pointerleave", onPointerLeave);
        window.removeEventListener("blur", onPointerLeave);
      }
      if (shouldAnimate) {
        document.removeEventListener("visibilitychange", onVisibility);
      }
    };
  }, [variant, interactive, focalX, focalY, pitch, opacity]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className={`unrlzd-halftone-canvas${props.className ? ` ${props.className}` : ""}`}
    />
  );
}
