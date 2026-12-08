import type { Chart } from "klinecharts";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ToolIcon, type ToolIconName } from "./icons.js";
import {
  CROSS_MODES,
  type CrossMode,
  DRAW_TOOLS,
  type DrawTool,
  MAGNET_LABEL,
  type ToolGroup,
} from "./tools.js";
import type { DrawingsController, NoteEditor } from "./useDrawings.js";

type FlyoutGroup = "cross" | ToolGroup;

const GROUP_META: Record<ToolGroup, { readonly label: string; readonly defaultTool: string }> = {
  lines: { label: "Lines", defaultTool: "trend" },
  shapes: { label: "Shapes & Measure", defaultTool: "fib" },
  marks: { label: "Marks & Notes", defaultTool: "text" },
};

const CROSS_ICON: Record<CrossMode, ToolIconName> = {
  cross: "cross",
  dot: "dot",
  arrow: "arrow",
};

const CROSS_LABEL: Record<CrossMode, string> = {
  cross: "Crosshair",
  dot: "Dot cursor",
  arrow: "Arrow cursor",
};

export function DrawToolbar(props: {
  readonly chart: Chart | null;
  readonly controller: DrawingsController;
  readonly mobileOpen?: boolean;
  readonly onCloseMobile?: () => void;
}) {
  const { chart, controller: d } = props;
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [fly, setFly] = useState<{ g: FlyoutGroup; top: number } | null>(null);
  const [lastByGroup, setLastByGroup] = useState<Record<ToolGroup, string>>({
    lines: "trend",
    shapes: "fib",
    marks: "text",
  });

  useEffect(() => {
    if (!fly) return;
    const onOutside = (e: Event) => {
      if (e instanceof KeyboardEvent) {
        if (e.key === "Escape") setFly(null);
        return;
      }
      if (!rootRef.current?.contains(e.target as Node)) setFly(null);
    };
    document.addEventListener("pointerdown", onOutside, true);
    document.addEventListener("keydown", onOutside, true);
    return () => {
      document.removeEventListener("pointerdown", onOutside, true);
      document.removeEventListener("keydown", onOutside, true);
    };
  }, [fly]);

  const toggleFly = (g: FlyoutGroup, btn: HTMLElement) => {
    setFly((cur) => (cur?.g === g ? null : { g, top: btn.offsetTop }));
  };

  const pickTool = (tool: DrawTool) => {
    setLastByGroup((prev) => ({ ...prev, [tool.group]: tool.id }));
    setFly(null);
    d.start(tool.id);
    props.onCloseMobile?.();
  };

  const renderGroupBtn = (g: ToolGroup) => {
    const tools = DRAW_TOOLS.filter((t) => t.group === g);
    const activeInGroup = tools.find((t) => t.id === d.activeToolId) ?? null;
    const remembered = tools.find((t) => t.id === lastByGroup[g]) ?? tools[0]!;
    const shown = activeInGroup ?? remembered;
    const isFlyOpen = fly?.g === g;
    const tip = `${GROUP_META[g].label} · ${shown.label}`;

    return (
      <button
        key={g}
        type="button"
        className="mvp-draw-btn"
        data-on={Boolean(activeInGroup) || isFlyOpen}
        data-tip={tip}
        data-testid={`draw-group-${g}`}
        aria-label={tip}
        aria-expanded={isFlyOpen}
        onClick={(e) => toggleFly(g, e.currentTarget)}
      >
        <ToolIcon name={shown.icon} size={15} />
        <span className="mvp-draw-corner" aria-hidden="true" />
      </button>
    );
  };

  return (
    <>
      {/* Desktop Vertical Rail */}
      <div
        ref={rootRef}
        className="mvp-draw-bar"
        role="toolbar"
        aria-label="Chart drawing tools"
        data-testid="draw-toolbar"
      >
        <div className="mvp-draw-col">
          {/* Crosshair mode flyout */}
          <button
            type="button"
            className="mvp-draw-btn"
            data-on={d.activeToolId === null && fly?.g === "cross"}
            data-tip={CROSS_LABEL[d.cross]}
            data-testid="draw-cursor"
            aria-label={CROSS_LABEL[d.cross]}
            aria-expanded={fly?.g === "cross"}
            onClick={(e) => toggleFly("cross", e.currentTarget)}
          >
            <ToolIcon name={CROSS_ICON[d.cross]} size={15} />
            <span className="mvp-draw-corner" aria-hidden="true" />
          </button>

          <span className="mvp-draw-sep" aria-hidden="true" />

          {/* Lines / Shapes / Marks flyout triggers */}
          {renderGroupBtn("lines")}
          {renderGroupBtn("shapes")}
          {renderGroupBtn("marks")}

          <span className="mvp-draw-sep" aria-hidden="true" />

          {/* Utilities: Magnet, Lock, Hide, Delete All */}
          <button
            type="button"
            className="mvp-draw-btn"
            data-on={d.magnet !== "normal"}
            data-mode={d.magnet}
            data-tip={MAGNET_LABEL[d.magnet]}
            data-testid="draw-magnet"
            aria-label={MAGNET_LABEL[d.magnet]}
            aria-pressed={d.magnet !== "normal"}
            onClick={d.cycleMagnet}
          >
            <ToolIcon name="magnet" size={15} />
            {d.magnet === "strong_magnet" && <span className="mvp-draw-dot" aria-hidden="true" />}
          </button>

          <button
            type="button"
            className="mvp-draw-btn"
            data-on={d.lockAll}
            data-tip={d.lockAll ? "Unlock drawings" : "Lock all drawings"}
            data-testid="draw-lock"
            aria-label={d.lockAll ? "Unlock drawings" : "Lock all drawings"}
            aria-pressed={d.lockAll}
            onClick={d.toggleLock}
          >
            <ToolIcon name={d.lockAll ? "lock" : "unlock"} size={15} />
          </button>

          <button
            type="button"
            className="mvp-draw-btn"
            data-on={d.hideAll}
            data-tip={d.hideAll ? "Show drawings" : "Hide all drawings"}
            data-testid="draw-hide"
            aria-label={d.hideAll ? "Show drawings" : "Hide all drawings"}
            aria-pressed={d.hideAll}
            onClick={d.toggleHide}
          >
            <ToolIcon name={d.hideAll ? "eyeOff" : "eye"} size={15} />
          </button>

          <button
            type="button"
            className="mvp-draw-btn mvp-draw-trash"
            disabled={d.count === 0}
            data-tip={d.count > 0 ? `Delete all drawings (${d.count})` : "No drawings to clear"}
            data-testid="draw-delete-all"
            aria-label="Delete all drawings"
            onClick={d.deleteAll}
          >
            <ToolIcon name="trash" size={15} />
            {d.count > 0 && <span className="mvp-draw-count num">{d.count > 9 ? "9+" : d.count}</span>}
          </button>
        </div>

        {/* Desktop Flyout Menu */}
        {fly && (
          <div
            className="mvp-draw-flyout"
            style={{ top: Math.max(4, Math.min(fly.top, 210)) }}
            role="menu"
            data-testid={`draw-flyout-${fly.g}`}
          >
            <div className="mvp-draw-fly-head">
              {fly.g === "cross" ? "Cursor mode" : GROUP_META[fly.g].label}
            </div>
            {fly.g === "cross"
              ? CROSS_MODES.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    role="menuitem"
                    className="mvp-draw-fly-item"
                    data-on={d.cross === m.id}
                    data-testid={`draw-cross-${m.id}`}
                    onClick={() => {
                      d.setCross(m.id);
                      d.cancelActive();
                      setFly(null);
                    }}
                  >
                    <ToolIcon name={CROSS_ICON[m.id]} size={15} />
                    <span>{m.label}</span>
                  </button>
                ))
              : DRAW_TOOLS.filter((t) => t.group === fly.g).map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    role="menuitem"
                    className="mvp-draw-fly-item"
                    data-on={d.activeToolId === t.id}
                    data-testid={`draw-tool-${t.id}`}
                    onClick={() => pickTool(t)}
                  >
                    <ToolIcon name={t.icon} size={15} />
                    <span>{t.label}</span>
                  </button>
                ))}
          </div>
        )}
      </div>

      {/* Mobile Floating Horizontal Tool Strip (when toggled via chart toolbar Tools button) */}
      {props.mobileOpen && (
        <div
          className="mvp-draw-mobile-strip"
          role="toolbar"
          aria-label="Mobile drawing tools"
          data-testid="mobile-draw-strip"
        >
          {DRAW_TOOLS.filter((t) =>
            ["trend", "hline", "hray", "fib", "rect", "measure", "text"].includes(t.id),
          ).map((t) => (
            <button
              key={t.id}
              type="button"
              className="mvp-draw-mob-btn"
              data-on={d.activeToolId === t.id}
              aria-label={t.label}
              onClick={() => pickTool(t)}
            >
              <ToolIcon name={t.icon} size={14} />
              <span>{t.label.replace("Price range ", "").replace("Horizontal ", "H-").replace(" retracement", "")}</span>
            </button>
          ))}
          <button
            type="button"
            className="mvp-draw-mob-btn"
            data-on={d.magnet !== "normal"}
            aria-label={MAGNET_LABEL[d.magnet]}
            onClick={d.cycleMagnet}
          >
            <ToolIcon name="magnet" size={14} />
            <span>{d.magnet === "normal" ? "Snap" : d.magnet === "weak_magnet" ? "Weak" : "Strong"}</span>
          </button>
          {d.count > 0 && (
            <button
              type="button"
              className="mvp-draw-mob-btn mvp-draw-mob-danger"
              aria-label="Delete all drawings"
              onClick={d.deleteAll}
            >
              <ToolIcon name="trash" size={14} />
              <span>Clear ({d.count})</span>
            </button>
          )}
        </div>
      )}

      {/* Inline Text Note Editor Portal */}
      {d.editor && chart && (
        <NoteInput
          key={d.editor.id}
          host={chart.getDom()}
          ed={d.editor}
          onCommit={d.commitNote}
          onCancel={d.cancelNote}
        />
      )}
    </>
  );
}

function NoteInput(props: {
  readonly host: HTMLElement | null;
  readonly ed: NoteEditor;
  readonly onCommit: (text: string) => void;
  readonly onCancel: () => void;
}) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const doneRef = useRef(false);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    const stop = (e: Event) => e.stopPropagation();
    const types = ["mousedown", "mouseup", "click", "dblclick", "touchstart", "wheel"];
    for (const t of types) el.addEventListener(t, stop);
    return () => {
      for (const t of types) el.removeEventListener(t, stop);
    };
  }, []);

  if (!props.host) return null;

  const finish = (commit: boolean) => {
    if (doneRef.current) return;
    doneRef.current = true;
    if (commit) props.onCommit(inputRef.current?.value ?? "");
    else props.onCancel();
  };

  return createPortal(
    <input
      ref={inputRef}
      className="mvp-draw-note-input"
      style={{ left: Math.max(8, props.ed.x), top: Math.max(8, props.ed.y - 28) }}
      defaultValue={props.ed.text}
      maxLength={500}
      placeholder="Add note..."
      aria-label="Chart note text"
      data-testid="draw-text-input"
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") finish(true);
        else if (e.key === "Escape") finish(false);
      }}
      onBlur={() => finish(true)}
    />,
    props.host,
  );
}
