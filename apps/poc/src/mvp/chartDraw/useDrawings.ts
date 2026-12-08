import type { Chart, Overlay, OverlayCreate, OverlayEvent, Point } from "klinecharts";
import { useCallback, useEffect, useRef, useState } from "react";
import { type CrossMode, DRAW_GROUP, type MagnetMode, toolById } from "./tools.js";

export interface SavedDrawing {
  readonly name: string;
  readonly points: readonly Partial<Point>[];
  readonly extendData?: unknown;
}

export interface NoteEditor {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly text: string;
}

export interface DrawingsController {
  readonly activeToolId: string | null;
  readonly cross: CrossMode;
  readonly magnet: MagnetMode;
  readonly lockAll: boolean;
  readonly hideAll: boolean;
  readonly count: number;
  readonly editor: NoteEditor | null;
  setCross(mode: CrossMode): void;
  cycleMagnet(): void;
  toggleLock(): void;
  toggleHide(): void;
  start(id: string): void;
  cancelActive(): void;
  deleteAll(): void;
  commitNote(text: string): void;
  cancelNote(): void;
}

const FINISHED = -1;
const CANDLE = "candle_pane";

/** Per-token in-memory drawing store for the current session. */
const sessionDrawings = new Map<string, SavedDrawing[]>();

export function crossStyles(mode: CrossMode) {
  const lines = mode === "cross";
  const dir = { show: true, line: { show: lines }, text: { show: true } };
  return { crosshair: { show: mode !== "arrow", horizontal: dir, vertical: dir } };
}

const isTypingTarget = (t: EventTarget | null) => {
  const el = t as HTMLElement | null;
  return Boolean(el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable));
};

export function normalizeSavedPoint(pt: Partial<Point>, scaleFactor: number): Partial<Point> {
  const sf = Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1;
  return {
    ...(typeof pt.timestamp === "number" ? { timestamp: pt.timestamp } : {}),
    ...(typeof pt.value === "number" && Number.isFinite(pt.value) ? { value: pt.value / sf } : {}),
  };
}

export function denormalizeSavedPoint(pt: Partial<Point>, scaleFactor: number): Partial<Point> {
  const sf = Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1;
  return {
    ...(typeof pt.timestamp === "number" ? { timestamp: pt.timestamp } : {}),
    ...(typeof pt.value === "number" && Number.isFinite(pt.value) ? { value: pt.value * sf } : {}),
  };
}

export function useDrawings(
  chart: Chart | null,
  tokenKey: string,
  mcMode: boolean,
  scaleFactor = 1,
): DrawingsController {
  const [activeToolId, setActiveToolId] = useState<string | null>(null);
  const [cross, setCross] = useState<CrossMode>("cross");
  const [magnet, setMagnet] = useState<MagnetMode>("normal");
  const [lockAll, setLockAll] = useState(false);
  const [hideAll, setHideAll] = useState(false);
  const [count, setCount] = useState(0);
  const [editor, setEditor] = useState<NoteEditor | null>(null);

  const safeScale = Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1;
  const flags = useRef({ magnet, lockAll, hideAll, mcMode, scaleFactor: safeScale, activeToolId });
  flags.current = { magnet, lockAll, hideAll, mcMode, scaleFactor: safeScale, activeToolId };

  const selected = useRef<string | null>(null);
  const drawing = useRef<string | null>(null);
  const session = useRef(-1);
  const gen = useRef(0);
  const handlersRef = useRef<Partial<OverlayCreate> | null>(null);
  const saveRef = useRef<(() => void) | null>(null);

  const pixelOf = useCallback(
    (o: Overlay) => {
      const p = o.points[0];
      if (!chart || !p) return null;
      const c = chart.convertToPixel({ ...p }, { paneId: CANDLE });
      const q = Array.isArray(c) ? c[0] : c;
      return q && typeof q.x === "number" && typeof q.y === "number" ? { x: q.x, y: q.y } : null;
    },
    [chart],
  );

  // Restore saved drawings on (chart, tokenKey) change and persist edits in-memory
  useEffect(() => {
    if (!chart) return;
    const my = ++gen.current;
    const live = () => session.current === my;
    let queued = false;

    const save = () => {
      if (queued || !live()) return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        if (!live()) return;
        const list: SavedDrawing[] = [];
        const sf = flags.current.scaleFactor;
        for (const o of chart.getOverlays({ groupId: DRAW_GROUP })) {
          if (o.currentStep !== FINISHED) continue;
          list.push({
            name: o.name,
            points: o.points.map((pt) => normalizeSavedPoint(pt, sf)),
            extendData: o.extendData,
          });
        }
        if (tokenKey) sessionDrawings.set(tokenKey, list);
        setCount(list.length);
      });
    };

    const openEditor = (o: Overlay, text: string) => {
      const at = pixelOf(o);
      if (at) setEditor({ id: o.id, x: at.x, y: at.y, text });
    };

    const handlers: Partial<OverlayCreate> = {
      onDrawEnd: (e: OverlayEvent<unknown>) => {
        if (!live()) return;
        drawing.current = null;
        setActiveToolId(null);
        if (e.overlay.name === "mvpText") openEditor(e.overlay, "");
        save();
      },
      onPressedMoveEnd: () => save(),
      onRemoved: (e: OverlayEvent<unknown>) => {
        if (selected.current === e.overlay.id) selected.current = null;
        save();
      },
      onSelected: (e: OverlayEvent<unknown>) => {
        selected.current = e.overlay.id;
      },
      onDeselected: (e: OverlayEvent<unknown>) => {
        if (selected.current === e.overlay.id) selected.current = null;
      },
      onDoubleClick: (e: OverlayEvent<unknown>) => {
        if (e.overlay.name === "mvpText") {
          const t = (e.overlay.extendData as { text?: string } | null)?.text ?? "";
          openEditor(e.overlay, t);
        }
      },
    };

    handlersRef.current = handlers;
    saveRef.current = save;

    session.current = -1;
    chart.removeOverlay({ groupId: DRAW_GROUP });
    session.current = my;
    drawing.current = null;
    selected.current = null;
    setEditor(null);
    setActiveToolId(null);

    const saved = tokenKey ? (sessionDrawings.get(tokenKey) ?? []) : [];
    const f = flags.current;
    for (const d of saved) {
      const ext =
        d.name === "mvpMeasure"
          ? {
              ...(d.extendData && typeof d.extendData === "object"
                ? (d.extendData as Record<string, unknown>)
                : {}),
              mcMode,
            }
          : d.extendData ?? undefined;
      chart.createOverlay({
        name: d.name,
        groupId: DRAW_GROUP,
        paneId: CANDLE,
        points: d.points.map((pt) => denormalizeSavedPoint(pt, safeScale)),
        extendData: ext,
        lock: f.lockAll,
        visible: !f.hideAll,
        mode: f.magnet,
        needDefaultXAxisFigure: false,
        needDefaultYAxisFigure: false,
        ...handlers,
      });
    }
    setCount(saved.length);

    return () => {
      session.current = -1;
      handlersRef.current = null;
      saveRef.current = null;
    };
  }, [chart, tokenKey, mcMode, safeScale, pixelOf]);

  // Apply crosshair / magnet / lock / hide changes to the chart
  useEffect(() => {
    chart?.setStyles(crossStyles(cross));
  }, [chart, cross]);

  useEffect(() => {
    chart?.overrideOverlay({ groupId: DRAW_GROUP, mode: magnet });
  }, [chart, magnet]);

  useEffect(() => {
    chart?.overrideOverlay({ groupId: DRAW_GROUP, lock: lockAll });
  }, [chart, lockAll]);

  useEffect(() => {
    chart?.overrideOverlay({ groupId: DRAW_GROUP, visible: !hideAll });
  }, [chart, hideAll]);

  // KLineChart 10.0.3 quick-click completion + right-click cancel of in-progress drawing
  useEffect(() => {
    if (!chart) return;
    const dom = chart.getDom();
    if (!dom) return;

    let lastUp = 0;
    let quickTimer: ReturnType<typeof setTimeout> | null = null;
    const onMouseUp = (e: MouseEvent) => {
      const now = e.timeStamp;
      const quick = now - lastUp < 520;
      lastUp = now;
      const id = drawing.current;
      if (!id || !quick || e.button !== 0) return;
      const before = chart.getOverlays({ id })[0]?.currentStep;
      if (quickTimer !== null) clearTimeout(quickTimer);
      quickTimer = setTimeout(() => {
        quickTimer = null;
        const o = chart.getOverlays({ id })[0];
        if (!o || drawing.current !== id || o.currentStep !== before) return;
        if (o.currentStep !== o.totalStep - 1 || o.points.length < o.totalStep - 1) return;
        const points = o.points.slice(0, o.totalStep - 1);
        drawing.current = null;
        const s = session.current;
        session.current = -1;
        chart.removeOverlay({ id });
        session.current = s;
        chart.createOverlay({
          name: o.name,
          groupId: DRAW_GROUP,
          paneId: CANDLE,
          points,
          extendData: o.extendData ?? undefined,
          mode: flags.current.magnet,
          lock: flags.current.lockAll,
          visible: !flags.current.hideAll,
          needDefaultXAxisFigure: false,
          needDefaultYAxisFigure: false,
          ...(handlersRef.current ?? {}),
        });
        setActiveToolId(null);
        saveRef.current?.();
      }, 0);
    };

    const onContextMenu = (e: MouseEvent) => {
      if (!drawing.current) return;
      e.preventDefault();
      chart.removeOverlay({ id: drawing.current });
      drawing.current = null;
      setActiveToolId(null);
    };

    dom.addEventListener("mouseup", onMouseUp, true);
    dom.addEventListener("contextmenu", onContextMenu, true);
    return () => {
      if (quickTimer !== null) clearTimeout(quickTimer);
      dom.removeEventListener("mouseup", onMouseUp, true);
      dom.removeEventListener("contextmenu", onContextMenu, true);
    };
  }, [chart]);

  // Escape cancels active drawing; Delete/Backspace deletes selected drawing
  useEffect(() => {
    if (!chart) return;
    const onKey = (e: KeyboardEvent) => {
      if (isTypingTarget(e.target)) return;
      if (e.key === "Escape" && drawing.current) {
        chart.removeOverlay({ id: drawing.current });
        drawing.current = null;
        setActiveToolId(null);
      } else if ((e.key === "Delete" || e.key === "Backspace") && selected.current) {
        chart.removeOverlay({ id: selected.current });
        selected.current = null;
        e.preventDefault();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [chart]);

  const cancelActive = useCallback(() => {
    if (chart && drawing.current) {
      chart.removeOverlay({ id: drawing.current });
      drawing.current = null;
    }
    setActiveToolId(null);
  }, [chart]);

  const start = useCallback(
    (id: string) => {
      if (!chart) return;
      const tool = toolById(id);
      const prev = drawing.current;
      if (prev) {
        chart.removeOverlay({ id: prev });
        drawing.current = null;
      }
      if (!tool || (flags.current.activeToolId === id && prev)) {
        setActiveToolId(null);
        return;
      }
      if (flags.current.hideAll) setHideAll(false);
      const made = chart.createOverlay({
        name: tool.overlay,
        groupId: DRAW_GROUP,
        paneId: CANDLE,
        mode: flags.current.magnet,
        lock: false,
        extendData: tool.overlay === "mvpMeasure" ? { mcMode: flags.current.mcMode } : undefined,
        needDefaultXAxisFigure: false,
        needDefaultYAxisFigure: false,
        ...(handlersRef.current ?? {}),
      });
      drawing.current = typeof made === "string" ? made : null;
      setActiveToolId(drawing.current ? id : null);
    },
    [chart],
  );

  const deleteAll = useCallback(() => {
    if (!chart) return;
    drawing.current = null;
    selected.current = null;
    setEditor(null);
    chart.removeOverlay({ groupId: DRAW_GROUP });
    setActiveToolId(null);
    if (tokenKey) sessionDrawings.set(tokenKey, []);
    setCount(0);
  }, [chart, tokenKey]);

  const commitNote = useCallback(
    (text: string) => {
      const ed = editor;
      setEditor(null);
      if (!chart || !ed) return;
      const t = text.trim().slice(0, 500);
      if (!t) {
        chart.removeOverlay({ id: ed.id });
      } else {
        chart.overrideOverlay({ id: ed.id, extendData: { text: t } });
        saveRef.current?.();
      }
    },
    [chart, editor],
  );

  const cancelNote = useCallback(() => {
    const ed = editor;
    setEditor(null);
    if (!chart || !ed) return;
    const o = chart.getOverlays({ id: ed.id })[0];
    const had = (o?.extendData as { text?: string } | null | undefined)?.text;
    if (!had) chart.removeOverlay({ id: ed.id });
  }, [chart, editor]);

  const cycleMagnet = useCallback(() => {
    setMagnet((m) => (m === "normal" ? "weak_magnet" : m === "weak_magnet" ? "strong_magnet" : "normal"));
  }, []);

  const toggleLock = useCallback(() => setLockAll((v) => !v), []);
  const toggleHide = useCallback(() => setHideAll((v) => !v), []);

  return {
    activeToolId,
    cross,
    magnet,
    lockAll,
    hideAll,
    count,
    editor,
    setCross,
    cycleMagnet,
    toggleLock,
    toggleHide,
    start,
    cancelActive,
    deleteAll,
    commitNote,
    cancelNote,
  };
}
