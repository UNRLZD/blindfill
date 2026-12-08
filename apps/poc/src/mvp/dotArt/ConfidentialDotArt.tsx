import {
  type PointerEvent as ReactPointerEvent,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

/**
 * UNRLZD Confidential Trenches — Bespoke Interactive Halftone Dot-Art.
 *
 * Pure #f4f4f2 paper dots on #0a0a0a obsidian ink. Zero neon glow, zero green wash,
 * zero loot crates. All animation respects `prefers-reduced-motion: reduce`, pauses
 * automatically offscreen via IntersectionObserver + visibilitychange, and cleans up
 * every rAF handle and listener on unmount.
 */

export const PAPER_RGB = "244,244,242";
export const HALFTONE_CORNER_MAX_OPACITY = 0.14;

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);

/* ---------------------------------------------------------------------------
 * 1. Pure Deterministic Geometry Builders (exported for unit verification)
 * -------------------------------------------------------------------------*/

export interface ShieldDot {
  readonly x: number;
  readonly y: number;
  readonly r: number;
  readonly alpha: number;
  readonly angle: number;
  readonly normR: number;
  readonly ring: number;
  readonly kind: "core" | "iris" | "shield";
}

interface Pt2 {
  readonly x: number;
  readonly y: number;
}

/**
 * Architectural heraldic shield contour in normalized [-1, 1] space, starting at
 * the exact top-center crown (0, -0.92) and tracing clockwise so even dot counts
 * preserve exact bilateral symmetry and place crisp dots at crown & bottom apex.
 */
function sampleShieldPerimeter(count: number): readonly Pt2[] {
  const segSamples = 48;
  const poly: Pt2[] = [];

  const pushArc = (fn: (t: number) => Pt2, includeEnd = false) => {
    const end = includeEnd ? segSamples : segSamples - 1;
    for (let i = 0; i <= end; i++) {
      poly.push(fn(i / segSamples));
    }
  };

  // 1. Top-center crown -> right shoulder
  pushArc((t) => {
    const x = 0.78 * t;
    const y = -0.92 + 0.14 * t * t;
    return { x, y };
  });
  // 2. Right upper cheek
  pushArc((t) => {
    const x = 0.78 - 0.04 * t;
    const y = -0.78 + 0.64 * t;
    return { x, y };
  });
  // 3. Right lower sweep -> bottom apex (quadratic Bezier)
  pushArc((t) => {
    const u = 1 - t;
    const x = u * u * 0.74 + 2 * u * t * 0.68;
    const y = u * u * -0.14 + 2 * u * t * 0.52 + t * t * 0.94;
    return { x, y };
  });
  // 4. Bottom apex -> left lower cheek (exact mirror)
  pushArc((t) => {
    const u = 1 - t;
    const x = -(2 * u * t * 0.68 + t * t * 0.74);
    const y = u * u * 0.94 + 2 * u * t * 0.52 + t * t * -0.14;
    return { x, y };
  });
  // 5. Left upper cheek
  pushArc((t) => {
    const x = -(0.74 + 0.04 * t);
    const y = -0.14 - 0.64 * t;
    return { x, y };
  });
  // 6. Left shoulder -> top-center crown
  pushArc((t) => {
    const u = 1 - t;
    const x = -0.78 * u;
    const y = -0.92 + 0.14 * u * u;
    return { x, y };
  }, true);

  // Arc-length parameterization for perfectly uniform dot pitch around the shield
  const cumLen: number[] = [0];
  let totalLen = 0;
  for (let i = 1; i < poly.length; i++) {
    const dx = poly[i]!.x - poly[i - 1]!.x;
    const dy = poly[i]!.y - poly[i - 1]!.y;
    totalLen += Math.hypot(dx, dy);
    cumLen.push(totalLen);
  }

  const out: Pt2[] = [];
  let segIdx = 0;
  for (let k = 0; k < count; k++) {
    const target = (k / count) * totalLen;
    while (segIdx < cumLen.length - 2 && cumLen[segIdx + 1]! < target) {
      segIdx++;
    }
    const l0 = cumLen[segIdx]!;
    const l1 = cumLen[segIdx + 1]!;
    const span = l1 - l0;
    const frac = span > 1e-6 ? (target - l0) / span : 0;
    const p0 = poly[segIdx]!;
    const p1 = poly[segIdx + 1]!;
    out.push({
      x: p0.x + (p1.x - p0.x) * frac,
      y: p0.y + (p1.y - p0.y) * frac,
    });
  }
  return out;
}

/**
 * Builds the deterministic monochrome halftone lattice for `DotPrivacyShield`.
 * Concentric contoured shield rings surrounding a circular cryptographic aperture iris
 * and a shielded core dot, lit cleanly from top-left in UNRLZD studio monochrome.
 */
export function buildPrivacyShieldField(size: number, dim = 1): readonly ShieldDot[] {
  const safeSize = Math.max(24, size);
  const safeDim = clamp01(dim);
  const cx = safeSize * 0.5;
  const cy = safeSize * 0.495;
  // Margin keeps interactive hover deflection & re-shield pulses cleanly inside bounds
  const half = safeSize * 0.42;

  const shieldSpecs: readonly { readonly scale: number; readonly count: number; readonly ring: number; readonly weight: number }[] =
    safeSize <= 40
      ? [
          { scale: 0.91, count: 18, ring: 3, weight: 1.0 },
          { scale: 0.62, count: 12, ring: 2, weight: 0.78 },
        ]
      : safeSize <= 60
        ? [
            { scale: 0.92, count: 24, ring: 4, weight: 1.0 },
            { scale: 0.68, count: 16, ring: 3, weight: 0.8 },
            { scale: 0.45, count: 10, ring: 2, weight: 0.64 },
          ]
        : [
            { scale: 0.93, count: 28, ring: 4, weight: 1.0 },
            { scale: 0.71, count: 20, ring: 3, weight: 0.82 },
            { scale: 0.49, count: 14, ring: 2, weight: 0.66 },
          ];

  const irisCount = safeSize <= 40 ? 8 : safeSize <= 60 ? 6 : 8;
  const irisRadius = safeSize <= 40 ? 0.29 : safeSize <= 60 ? 0.23 : 0.26;
  const dots: ShieldDot[] = [];

  const pushDot = (
    nx: number,
    ny: number,
    ring: number,
    weight: number,
    kind: ShieldDot["kind"],
  ) => {
    const light = Math.exp(-((nx + 0.34) ** 2 + (ny + 0.42) ** 2) / 1.48);
    const x = cx + nx * half;
    const y = cy + ny * half;
    const normR = clamp01(Math.hypot(nx, ny));
    const angle = Math.atan2(ny, nx);
    const r = Math.max(0.75, safeSize * 0.0235 * (0.66 + 0.34 * weight + 0.24 * light));
    const alpha = clamp01((0.36 + 0.62 * weight) * (0.56 + 0.44 * light) * safeDim);
    dots.push({ x, y, r, alpha, angle, normR, ring, kind });
  };

  for (const spec of shieldSpecs) {
    const pts = sampleShieldPerimeter(spec.count);
    for (const p of pts) {
      pushDot(p.x * spec.scale, p.y * spec.scale, spec.ring, spec.weight, "shield");
    }
  }

  for (let i = 0; i < irisCount; i++) {
    const theta = -Math.PI / 2 + (i / irisCount) * Math.PI * 2;
    pushDot(
      Math.cos(theta) * irisRadius,
      Math.sin(theta) * irisRadius,
      1,
      0.74,
      "iris",
    );
  }

  // Hidden core focal dot
  pushDot(0, 0, 0, 0.96, "core");

  return dots;
}

export interface VeilDot {
  readonly x: number;
  readonly y: number;
  readonly r: number;
  readonly alpha: number;
  readonly group: "left-trace" | "veil" | "right-trace";
  readonly col: number;
  readonly rowFrac: number;
}

/**
 * Builds the deterministic halftone lattice for `DotVeilBridge`.
 * Left funding trace terminates into a 3-column staggered vertical halftone veil,
 * cleanly separated by an obsidian severance gap from the isolated right trace.
 */
export function buildVeilBridgeField(width: number, height: number): readonly VeilDot[] {
  const w = Math.max(40, width);
  const h = Math.max(32, height);
  const baseUnit = Math.min(w, h);
  const dots: VeilDot[] = [];

  // Left incoming trace (terminates strictly before the veil at x <= 0.28 * w)
  const leftXs = [0.09, 0.18, 0.27];
  leftXs.forEach((fx, idx) => {
    dots.push({
      x: w * fx,
      y: h * 0.5,
      r: Math.max(0.85, baseUnit * (0.025 + idx * 0.002)),
      alpha: 0.34 + idx * 0.11,
      group: "left-trace",
      col: idx,
      rowFrac: 0.5,
    });
  });

  // Central 3-column staggered vertical halftone veil (x in [0.42, 0.58] * w)
  const veilCols: readonly { readonly fx: number; readonly rows: number; readonly padY: number; readonly weight: number }[] = [
    { fx: 0.43, rows: 6, padY: 0.16, weight: 0.72 },
    { fx: 0.5, rows: 7, padY: 0.11, weight: 1.0 },
    { fx: 0.57, rows: 6, padY: 0.16, weight: 0.72 },
  ];

  veilCols.forEach((vc, colIdx) => {
    for (let r = 0; r < vc.rows; r++) {
      const frac = vc.rows > 1 ? r / (vc.rows - 1) : 0.5;
      const fy = vc.padY + frac * (1 - vc.padY * 2);
      const centerBell = Math.exp(-(((fy - 0.5) / 0.42) ** 2));
      dots.push({
        x: w * vc.fx,
        y: h * fy,
        r: Math.max(0.85, baseUnit * (0.021 + 0.015 * vc.weight * (0.45 + 0.55 * centerBell))),
        alpha: clamp01((0.32 + 0.64 * vc.weight) * (0.46 + 0.54 * centerBell)),
        group: "veil",
        col: colIdx,
        rowFrac: frac,
      });
    }
  });

  // Isolated right trace (begins strictly after the veil severance gap at x >= 0.73 * w)
  const rightXs = [0.73, 0.82, 0.91];
  rightXs.forEach((fx, idx) => {
    dots.push({
      x: w * fx,
      y: h * 0.5,
      r: Math.max(0.85, baseUnit * (0.026 - idx * 0.001)),
      alpha: 0.32 + (2 - idx) * 0.09,
      group: "right-trace",
      col: idx,
      rowFrac: 0.5,
    });
  });

  return dots;
}

export interface CornerDot {
  readonly x: number;
  readonly y: number;
  readonly r: number;
  readonly alpha: number;
  readonly phase: number;
}

/**
 * Restrained top-right radial halftone corner plate. Strictly capped at <= 0.14 opacity.
 */
export function buildHalftoneCornerField(
  cols = 16,
  rows = 10,
  pitch = 8,
): readonly CornerDot[] {
  const w = cols * pitch;
  const h = rows * pitch;
  const list: CornerDot[] = [];
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      const x = (i + 0.5) * pitch;
      const y = (j + 0.5) * pitch;
      const dx = (w - x) / w;
      const dy = y / h;
      const d2 = dx * dx + dy * dy * 1.15;
      const g = Math.exp(-d2 / 0.34);
      if (g < 0.08) continue;
      list.push({
        x,
        y,
        r: pitch * (0.11 + 0.13 * g),
        alpha: Math.min(HALFTONE_CORNER_MAX_OPACITY, HALFTONE_CORNER_MAX_OPACITY * g),
        phase: dx * 3.1 + dy * 2.4,
      });
    }
  }
  return list;
}

/* ---------------------------------------------------------------------------
 * Shared Canvas Utility: Alpha-Bucketed Monochrome Paper Dot Renderer
 * -------------------------------------------------------------------------*/

function fillMonochromeBuckets(
  ctx: CanvasRenderingContext2D,
  buckets: Map<number, Path2D>,
  levels = 40,
) {
  for (const [step, path] of buckets) {
    ctx.fillStyle = `rgba(${PAPER_RGB},${(step / levels).toFixed(3)})`;
    ctx.fill(path);
  }
}

function addDotToBuckets(
  buckets: Map<number, Path2D>,
  x: number,
  y: number,
  r: number,
  alpha: number,
  levels = 40,
) {
  if (alpha < 0.015 || r < 0.3) return;
  const step = Math.min(levels, Math.max(1, Math.round(clamp01(alpha) * levels)));
  let path = buckets.get(step);
  if (!path) {
    path = new Path2D();
    buckets.set(step, path);
  }
  path.moveTo(x + r, y);
  path.arc(x, y, r, 0, Math.PI * 2);
}

function prefersReducedMotionNow(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/* ---------------------------------------------------------------------------
 * 2. DotPrivacyShield — Interactive Animated Halftone Privacy Shield / Aperture
 * -------------------------------------------------------------------------*/

export const DotPrivacyShield = memo(function DotPrivacyShield(props: {
  readonly size?: number;
  readonly dim?: number;
  readonly className?: string;
  readonly testId?: string;
}) {
  const size = props.size ?? 48;
  const dim = props.dim ?? 1;
  const dots = useMemo(() => buildPrivacyShieldField(size, dim), [size, dim]);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const interactionRef = useRef({
    hovering: false,
    tx: size * 0.5,
    ty: size * 0.5,
    x: size * 0.5,
    y: size * 0.5,
    strength: 0,
    pulseStartMs: -10_000,
  });
  const [pulseCount, setPulseCount] = useState(0);

  const triggerReshield = useCallback(() => {
    interactionRef.current.pulseStartMs = performance.now();
    setPulseCount((c) => c + 1);
  }, []);

  const handlePointerMove = useCallback(
    (e: ReactPointerEvent<HTMLCanvasElement>) => {
      const rect = e.currentTarget.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const lx = ((e.clientX - rect.left) / rect.width) * size;
      const ly = ((e.clientY - rect.top) / rect.height) * size;
      const st = interactionRef.current;
      if (!st.hovering) {
        st.x = lx;
        st.y = ly;
        st.hovering = true;
      }
      st.tx = lx;
      st.ty = ly;
    },
    [size],
  );

  const handlePointerLeave = useCallback(() => {
    interactionRef.current.hovering = false;
  }, []);

  useEffect(() => {
    const cv = canvasRef.current;
    if (!cv) return;

    let disposed = false;
    let rafId: number | null = null;
    let inView = true;
    let pageVisible = typeof document === "undefined" ? true : !document.hidden;
    let reducedMotion = prefersReducedMotionNow();

    const cx = size * 0.5;
    const cy = size * 0.495;
    const influenceRadius = Math.max(14, size * 0.38);
    const maxPush = Math.max(2.2, size * 0.085);
    const pulseDurationMs = 680;

    const renderFrame = (nowMs: number, staticMode: boolean) => {
      if (disposed) return;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const targetPx = Math.round(size * dpr);
      if (cv.width !== targetPx || cv.height !== targetPx) {
        cv.width = targetPx;
        cv.height = targetPx;
      }
      const ctx = cv.getContext("2d");
      if (!ctx) return;

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, size, size);

      const st = interactionRef.current;
      const targetStrength = st.hovering ? 1 : 0;
      if (staticMode) {
        st.strength = 0;
      } else {
        st.x += (st.tx - st.x) * 0.26;
        st.y += (st.ty - st.y) * 0.26;
        st.strength += (targetStrength - st.strength) * 0.2;
      }

      const t = staticMode ? 0 : nowMs * 0.001;
      const pulseElapsed = nowMs - st.pulseStartMs;
      const pulseActive = !staticMode && pulseElapsed >= 0 && pulseElapsed < pulseDurationMs;
      const pulseNorm = pulseActive ? pulseElapsed / pulseDurationMs : 0;
      const waveFront = pulseNorm * 1.25;
      const pulseFade = pulseActive ? 1 - pulseNorm : 0;

      const buckets = new Map<number, Path2D>();

      for (let i = 0; i < dots.length; i++) {
        const d = dots[i]!;
        let dx = d.x;
        let dy = d.y;

        // Subtle calm iris rotation around shield core
        if (!staticMode && d.kind === "iris") {
          const rot = t * 0.34;
          const rx = d.x - cx;
          const ry = d.y - cy;
          const c = Math.cos(rot);
          const s = Math.sin(rot);
          dx = cx + rx * c - ry * s;
          dy = cy + rx * s + ry * c;
        }

        // Calm orbital phase-luminance shimmer
        const orbital = staticMode
          ? 0
          : Math.sin(d.angle - t * 1.35 + d.ring * 1.15);
        let r = d.r * (1 + 0.11 * orbital);
        let alpha = d.alpha * (0.86 + 0.16 * orbital);

        // Interactive hover: outward halftone ripple + cryptographic scramble deflection
        if (!staticMode && st.strength > 0.01) {
          const vx = dx - st.x;
          const vy = dy - st.y;
          const dist = Math.hypot(vx, vy);
          const infl = Math.exp(-(dist * dist) / (influenceRadius * influenceRadius)) * st.strength;
          if (infl > 0.015) {
            const invD = dist > 0.5 ? 1 / dist : 0;
            const nx = dist > 0.5 ? vx * invD : Math.cos(d.angle);
            const ny = dist > 0.5 ? vy * invD : Math.sin(d.angle);
            // Tangential micro-scramble perpendicular to pointer vector
            const scramble = staticMode ? 0 : Math.sin(d.angle * 5 + t * 9.5 + d.ring) * maxPush * 0.36 * infl;
            dx += nx * maxPush * infl - ny * scramble;
            dy += ny * maxPush * infl + nx * scramble;
            r *= 1 + 0.32 * infl;
            alpha = Math.min(1, alpha + 0.42 * infl);
          }
        }

        // Click: radial "re-shield" pulse expanding from hidden core outward
        if (pulseActive) {
          const ringDelta = Math.abs(d.normR - waveFront);
          if (ringDelta < 0.28) {
            const wave = Math.cos((ringDelta / 0.28) * (Math.PI * 0.5)) * pulseFade;
            const push = maxPush * 0.95 * wave;
            dx += Math.cos(d.angle) * push;
            dy += Math.sin(d.angle) * push;
            r *= 1 + 0.38 * wave;
            alpha = Math.min(1, alpha + 0.52 * wave);
          }
        }

        addDotToBuckets(buckets, dx, dy, r, alpha);
      }

      fillMonochromeBuckets(ctx, buckets);
    };

    const tick = (now: number) => {
      rafId = null;
      if (disposed || reducedMotion || !inView || !pageVisible) return;
      renderFrame(now, false);
      rafId = window.requestAnimationFrame(tick);
    };

    const syncLoop = () => {
      if (disposed) return;
      if (reducedMotion || !inView || !pageVisible) {
        if (rafId !== null) {
          window.cancelAnimationFrame(rafId);
          rafId = null;
        }
        renderFrame(performance.now(), true);
        return;
      }
      if (rafId === null) {
        rafId = window.requestAnimationFrame(tick);
      }
    };

    const io =
      typeof IntersectionObserver !== "undefined"
        ? new IntersectionObserver(
            (entries) => {
              const last = entries[entries.length - 1];
              if (last) inView = last.isIntersecting;
              syncLoop();
            },
            { threshold: 0.01 },
          )
        : null;
    io?.observe(cv);

    const onVisibility = () => {
      pageVisible = !document.hidden;
      syncLoop();
    };
    document.addEventListener("visibilitychange", onVisibility);

    const mq =
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : null;
    const onMotionChange = () => {
      reducedMotion = Boolean(mq?.matches);
      syncLoop();
    };
    mq?.addEventListener?.("change", onMotionChange);

    renderFrame(performance.now(), reducedMotion);
    syncLoop();

    return () => {
      disposed = true;
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      io?.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
      mq?.removeEventListener?.("change", onMotionChange);
    };
  }, [dots, size]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      title="Hover to deflect · Click to re-shield"
      data-testid={props.testId ?? "dot-privacy-shield"}
      data-pulse-count={pulseCount}
      className={`mvp-dot-art-canvas mvp-dot-art-interactive${props.className ? ` ${props.className}` : ""}`}
      style={{ width: size, height: size }}
      onPointerMove={handlePointerMove}
      onPointerLeave={handlePointerLeave}
      onClick={triggerReshield}
    />
  );
});

/* ---------------------------------------------------------------------------
 * 3. DotVeilBridge — Interactive Live Halftone Zero-Link Barrier Curtain
 * -------------------------------------------------------------------------*/

export const DotVeilBridge = memo(function DotVeilBridge(props: {
  readonly width?: number;
  readonly height?: number;
  readonly className?: string;
  readonly testId?: string;
}) {
  const width = props.width ?? 60;
  const height = props.height ?? 44;
  const dots = useMemo(() => buildVeilBridgeField(width, height), [width, height]);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const interactionRef = useRef({
    hovering: false,
    tx: width * 0.5,
    ty: height * 0.5,
    x: width * 0.5,
    y: height * 0.5,
    strength: 0,
    burstStartMs: -10_000,
  });
  const [burstCount, setBurstCount] = useState(0);

  const triggerSeverBurst = useCallback(() => {
    interactionRef.current.burstStartMs = performance.now();
    setBurstCount((c) => c + 1);
  }, []);

  const handlePointerMove = useCallback(
    (e: ReactPointerEvent<HTMLCanvasElement>) => {
      const rect = e.currentTarget.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const lx = ((e.clientX - rect.left) / rect.width) * width;
      const ly = ((e.clientY - rect.top) / rect.height) * height;
      const st = interactionRef.current;
      if (!st.hovering) {
        st.x = lx;
        st.y = ly;
        st.hovering = true;
      }
      st.tx = lx;
      st.ty = ly;
    },
    [width, height],
  );

  const handlePointerLeave = useCallback(() => {
    interactionRef.current.hovering = false;
  }, []);

  useEffect(() => {
    const cv = canvasRef.current;
    if (!cv) return;

    let disposed = false;
    let rafId: number | null = null;
    let inView = true;
    let pageVisible = typeof document === "undefined" ? true : !document.hidden;
    let reducedMotion = prefersReducedMotionNow();

    const influenceR = Math.max(15, Math.min(width, height) * 0.45);
    const maxScatter = Math.max(3.2, width * 0.08);
    const burstDurationMs = 620;

    const renderFrame = (nowMs: number, staticMode: boolean) => {
      if (disposed) return;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const targetW = Math.round(width * dpr);
      const targetH = Math.round(height * dpr);
      if (cv.width !== targetW || cv.height !== targetH) {
        cv.width = targetW;
        cv.height = targetH;
      }
      const ctx = cv.getContext("2d");
      if (!ctx) return;

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);

      const st = interactionRef.current;
      const targetStrength = st.hovering ? 1 : 0;
      if (staticMode) {
        st.strength = 0;
      } else {
        st.x += (st.tx - st.x) * 0.28;
        st.y += (st.ty - st.y) * 0.28;
        st.strength += (targetStrength - st.strength) * 0.22;
      }

      const t = staticMode ? 0 : nowMs * 0.001;
      const burstElapsed = nowMs - st.burstStartMs;
      const burstActive = !staticMode && burstElapsed >= 0 && burstElapsed < burstDurationMs;
      const burstNorm = burstActive ? burstElapsed / burstDurationMs : 0;
      const burstWave = burstActive ? Math.sin(burstNorm * Math.PI) * (1 - burstNorm * 0.35) : 0;

      // Incoming left trace probe sweeps 0 -> 1 and dissipates at the veil
      const probePhase = (t * 0.72) % 1;

      const buckets = new Map<number, Path2D>();

      for (let i = 0; i < dots.length; i++) {
        const d = dots[i]!;
        let dx = d.x;
        let dy = d.y;
        let r = d.r;
        let alpha = d.alpha;

        if (d.group === "veil") {
          const shimmer = staticMode
            ? 0
            : Math.sin(d.rowFrac * 5.2 - t * 2.5 + d.col * 1.15);
          r *= 1 + 0.14 * shimmer;
          alpha = clamp01(alpha * (0.82 + 0.24 * shimmer));
          // Subtle vertical breathing shear
          if (!staticMode) {
            dx += Math.sin(d.rowFrac * 3.8 + t * 1.8 + d.col) * 0.55;
          }
        } else if (d.group === "left-trace" && !staticMode) {
          // Probe travels toward the veil and gets blocked
          const pos = d.col / 2.2;
          const dist = Math.abs(probePhase - pos);
          const ping = Math.exp(-(dist * dist) / 0.05);
          r *= 1 + 0.28 * ping;
          alpha = clamp01(alpha + 0.35 * ping);
        } else if (d.group === "right-trace" && !staticMode) {
          // Independent subtle ambient pulse (strictly out of phase with left trace)
          const calm = Math.sin(t * 1.4 - d.col * 0.9 + 2.1);
          alpha = clamp01(alpha * (0.85 + 0.15 * calm));
        }

        // Hover scatter: probing cursor deflects & scatters the veil curtain
        if (!staticMode && st.strength > 0.01) {
          const vx = dx - st.x;
          const vy = dy - st.y;
          const dist = Math.hypot(vx, vy);
          const infl = Math.exp(-(dist * dist) / (influenceR * influenceR)) * st.strength;
          if (infl > 0.015) {
            const invD = dist > 0.5 ? 1 / dist : 0;
            const nx = dist > 0.5 ? vx * invD : (d.col - 1) * 0.7;
            const ny = dist > 0.5 ? vy * invD : (d.rowFrac - 0.5) * 1.4;
            const jitter = staticMode ? 0 : Math.sin(i * 2.7 + t * 11) * 1.1 * infl;
            dx += nx * maxScatter * infl + jitter * 0.5;
            dy += ny * maxScatter * 0.85 * infl + jitter;
            r *= 1 + 0.3 * infl;
            alpha = Math.min(1, alpha + 0.44 * infl);
          }
        }

        // Click severance burst: scatters barrier columns cleanly outward and re-locks
        if (burstActive && d.group === "veil") {
          const colDir = d.col === 1 ? (d.rowFrac < 0.5 ? -0.6 : 0.6) : d.col === 0 ? -1 : 1;
          const vertDir = (d.rowFrac - 0.5) * 1.4;
          dx += colDir * maxScatter * 0.9 * burstWave;
          dy += vertDir * maxScatter * 0.45 * burstWave;
          r *= 1 + 0.35 * burstWave;
          alpha = Math.min(1, alpha + 0.48 * burstWave);
        }

        addDotToBuckets(buckets, dx, dy, r, alpha);
      }

      fillMonochromeBuckets(ctx, buckets);
    };

    const tick = (now: number) => {
      rafId = null;
      if (disposed || reducedMotion || !inView || !pageVisible) return;
      renderFrame(now, false);
      rafId = window.requestAnimationFrame(tick);
    };

    const syncLoop = () => {
      if (disposed) return;
      if (reducedMotion || !inView || !pageVisible) {
        if (rafId !== null) {
          window.cancelAnimationFrame(rafId);
          rafId = null;
        }
        renderFrame(performance.now(), true);
        return;
      }
      if (rafId === null) {
        rafId = window.requestAnimationFrame(tick);
      }
    };

    const io =
      typeof IntersectionObserver !== "undefined"
        ? new IntersectionObserver(
            (entries) => {
              const last = entries[entries.length - 1];
              if (last) inView = last.isIntersecting;
              syncLoop();
            },
            { threshold: 0.01 },
          )
        : null;
    io?.observe(cv);

    const onVisibility = () => {
      pageVisible = !document.hidden;
      syncLoop();
    };
    document.addEventListener("visibilitychange", onVisibility);

    const mq =
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : null;
    const onMotionChange = () => {
      reducedMotion = Boolean(mq?.matches);
      syncLoop();
    };
    mq?.addEventListener?.("change", onMotionChange);

    renderFrame(performance.now(), reducedMotion);
    syncLoop();

    return () => {
      disposed = true;
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      io?.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
      mq?.removeEventListener?.("change", onMotionChange);
    };
  }, [dots, width, height]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      title="No on-chain funding path · Hover or click veil"
      data-testid={props.testId ?? "dot-veil-bridge"}
      data-burst-count={burstCount}
      className={`mvp-dot-art-canvas mvp-dot-art-interactive mvp-veil-canvas${props.className ? ` ${props.className}` : ""}`}
      style={{ width, height }}
      onPointerMove={handlePointerMove}
      onPointerLeave={handlePointerLeave}
      onClick={triggerSeverBurst}
    />
  );
});

/* ---------------------------------------------------------------------------
 * 4. HalftoneCorner — Subtle Monochrome Corner Plate (<= 0.14 opacity, static)
 * -------------------------------------------------------------------------*/

export const HalftoneCorner = memo(function HalftoneCorner(props: {
  readonly className?: string;
  readonly cols?: number;
  readonly rows?: number;
  readonly pitch?: number;
}) {
  const cols = props.cols ?? 16;
  const rows = props.rows ?? 10;
  const pitch = props.pitch ?? 8;
  const w = cols * pitch;
  const h = rows * pitch;

  const dots = useMemo(() => buildHalftoneCornerField(cols, rows, pitch), [cols, rows, pitch]);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const cv = canvasRef.current;
    if (!cv) return;

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const targetW = Math.round(w * dpr);
    const targetH = Math.round(h * dpr);
    if (cv.width !== targetW || cv.height !== targetH) {
      cv.width = targetW;
      cv.height = targetH;
    }
    const ctx = cv.getContext("2d");
    if (!ctx) return;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const buckets = new Map<number, Path2D>();
    for (let i = 0; i < dots.length; i++) {
      const d = dots[i]!;
      addDotToBuckets(buckets, d.x, d.y, d.r, Math.min(HALFTONE_CORNER_MAX_OPACITY, d.alpha), 50);
    }
    fillMonochromeBuckets(ctx, buckets, 50);
  }, [dots, w, h]);

  return (
    <canvas
      ref={canvasRef}
      width={w}
      height={h}
      className={props.className}
      style={{ display: "block", width: w, height: h, pointerEvents: "none" }}
      aria-hidden="true"
    />
  );
});
