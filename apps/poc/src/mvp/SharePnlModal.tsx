import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { ChainId } from "@unrlzd/blindfill";
import { Check, Copy, Download, Eye, EyeOff, X } from "lucide-react";
import { motion } from "motion/react";
import { toast } from "sonner";
import type { CandleBar } from "../api.js";
import {
  CHAIN_META,
  EMPTY_DASH,
  formatHoldDuration,
  formatSignedPct,
  formatSignedUsd,
  formatTokenPrice,
} from "./format.js";
import {
  CARD_FONTS,
  CARD_H,
  CARD_SCALE,
  CARD_W,
  type CardAssets,
  type ShareCardView,
  type ShareMark,
  canvasPng,
  downloadBlob,
  drawTradeCard,
  loadIcon,
  loadLocalSvg,
  loadLogo,
} from "./share/card.js";
import {
  CREW,
  type CastSet,
  NONE,
  castOf,
  defaultMeme,
  loadFigure,
  pickLabel,
  saveCastSet,
  savePick,
  savedCastSet,
  savedPick,
  thumbSrc,
} from "./share/cast.js";
import type { Figure } from "./share/plate.js";

export interface SharePnlData {
  readonly symbol: string;
  readonly tokenIcon?: string;
  readonly chain: ChainId;
  readonly status: "OPEN" | "CLOSED";
  readonly pnlPct: number;
  readonly pnlUsd: number;
  readonly costUsd: number;
  readonly valueUsd: number;
  readonly entryPriceUsd: number | null;
  readonly markPriceUsd: number | null;
  readonly hasLivePrice?: boolean;
  readonly openedAtMs?: number;
  readonly walletIndex: number;
  readonly walletAddressW: string;
  readonly candles?: readonly CandleBar[];
}

export function SharePnlModal(props: {
  readonly data: SharePnlData;
  readonly onClose: () => void;
}) {
  const titleId = useId();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const stripRef = useRef<HTMLDivElement | null>(null);
  const [hideAmounts, setHideAmounts] = useState(false);
  const [castSet, setCastSet] = useState<CastSet>(() => savedCastSet());
  const [charId, setCharId] = useState<string>(() => {
    const initialSet = savedCastSet();
    const saved = savedPick(initialSet);
    if (saved) return saved;
    return initialSet === "memes" ? defaultMeme(props.data.pnlPct) : CREW[0]!.id;
  });
  const [fig, setFig] = useState<{ key: string; figure: Figure | null } | null>(null);
  const [assets, setAssets] = useState<{
    icon: HTMLImageElement | null;
    chainIcon: HTMLImageElement | null;
    logo: HTMLImageElement | null;
    ready: boolean;
  }>({ icon: null, chainIcon: null, logo: null, ready: false });
  const [copiedImg, setCopiedImg] = useState(false);

  const ch = CHAIN_META[props.data.chain];
  const members = useMemo(() => castOf(castSet), [castSet]);
  const figKey = `${castSet}:${charId}`;

  const view = useMemo<ShareCardView>(() => {
    const hasPrice = props.data.hasLivePrice ?? true;
    const up = props.data.pnlPct >= 0;
    const holdMs = props.data.openedAtMs ? Math.max(0, Date.now() - props.data.openedAtMs) : null;
    return {
      symbol: props.data.symbol,
      pill: props.data.status,
      up,
      pct: hasPrice ? formatSignedPct(props.data.pnlPct) : EMPTY_DASH,
      pnl: hideAmounts ? null : hasPrice ? `${formatSignedUsd(props.data.pnlUsd)} USDC` : "No live quote",
      pnlSub: hideAmounts
        ? null
        : hasPrice
          ? `$${props.data.costUsd.toFixed(2)} -> $${props.data.valueUsd.toFixed(2)}`
          : `Cost $${props.data.costUsd.toFixed(2)}`,
      stats: [
        { label: "Entry", value: formatTokenPrice(props.data.entryPriceUsd) },
        {
          label: props.data.status === "OPEN" ? "Now" : "Exit",
          value: formatTokenPrice(props.data.markPriceUsd),
        },
        { label: "Held", value: holdMs !== null ? formatHoldDuration(holdMs) : `W_${props.data.walletIndex}` },
      ],
    };
  }, [props.data, hideAmounts]);

  const { path, marks } = useMemo<{ path: number[] | null; marks: ShareMark[] }>(() => {
    const closes = (props.data.candles ?? []).slice(-48).map((c) => c.c).filter((n) => Number.isFinite(n) && n > 0);
    if (closes.length < 2) {
      if (props.data.entryPriceUsd && props.data.markPriceUsd) {
        const p = [props.data.entryPriceUsd, props.data.markPriceUsd];
        return {
          path: p,
          marks: props.data.status === "CLOSED" ? [{ i: 0, side: "B" }, { i: 1, side: "S" }] : [{ i: 0, side: "B" }],
        };
      }
      return { path: null, marks: [] };
    }
    const buyIdx = Math.max(0, Math.floor(closes.length * 0.14));
    const m: ShareMark[] = [{ i: buyIdx, side: "B" }];
    if (props.data.status === "CLOSED") m.push({ i: closes.length - 1, side: "S" });
    return { path: closes, marks: m };
  }, [props.data.candles, props.data.entryPriceUsd, props.data.markPriceUsd, props.data.status]);

  // Load fonts, UNRLZD dot-matrix wordmark (/share-art/logo/wordmark-small-p4-1x.svg), real token logo, and chain badge
  useEffect(() => {
    let active = true;
    const fonts = Promise.all(CARD_FONTS.map((f) => document.fonts.load(f))).catch(() => []);
    void Promise.all([loadIcon(props.data.tokenIcon), loadLocalSvg(ch.icon), loadLogo(), fonts]).then(
      ([icon, chainIcon, logo]) => {
        if (!active) return;
        setAssets({ icon, chainIcon, logo, ready: true });
      },
    );
    return () => {
      active = false;
    };
  }, [props.data.tokenIcon, ch.icon]);

  // Load selected halftone dot-art figure on demand
  useEffect(() => {
    let active = true;
    void loadFigure(castSet, charId).then((figure) => {
      if (active) setFig({ key: `${castSet}:${charId}`, figure });
    });
    return () => {
      active = false;
    };
  }, [castSet, charId]);

  // Scroll active character tile into view on open or cast switch
  useEffect(() => {
    const activeTile = stripRef.current?.querySelector("input:checked")?.closest("label");
    activeTile?.scrollIntoView?.({ inline: "center", block: "nearest", behavior: "smooth" });
  }, [castSet]);

  const live = assets.ready && fig?.key === figKey;

  const cardAssets = useMemo<CardAssets>(
    () => ({
      icon: assets.icon,
      chainIcon: assets.chainIcon,
      logo: assets.logo,
      path,
      marks,
      figure: fig?.figure ?? null,
    }),
    [assets.icon, assets.chainIcon, assets.logo, path, marks, fig],
  );

  useEffect(() => {
    const c = canvasRef.current;
    const ctx = c?.getContext("2d");
    if (!c || !ctx || !live) return;
    ctx.setTransform(CARD_SCALE, 0, 0, CARD_SCALE, 0, 0);
    drawTradeCard(ctx, view, cardAssets);
  }, [view, cardAssets, live]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") props.onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [props.onClose]);

  useEffect(() => {
    if (!copiedImg) return;
    const t = setTimeout(() => setCopiedImg(false), 1800);
    return () => clearTimeout(t);
  }, [copiedImg]);

  function switchCast(nextSet: CastSet) {
    if (nextSet === castSet) return;
    setCastSet(nextSet);
    saveCastSet(nextSet);
    const saved = savedPick(nextSet);
    const nextId =
      saved && saved !== NONE
        ? saved
        : nextSet === "memes"
          ? defaultMeme(props.data.pnlPct)
          : CREW[0]!.id;
    setCharId(nextId);
    savePick(nextSet, nextId);
  }

  function pick(id: string) {
    setCharId(id);
    savePick(castSet, id);
  }

  const fileName = `unrlzd-${props.data.symbol.toLowerCase().replace(/[^a-z0-9]+/g, "") || "trade"}-${props.data.status.toLowerCase()}.png`;

  async function getPng(): Promise<Blob> {
    const c = canvasRef.current;
    if (!c) throw new Error("Card is still loading");
    return canvasPng(c);
  }

  async function handleSave() {
    try {
      downloadBlob(await getPng(), fileName);
      toast.success("Saved 1600x900 PNG");
    } catch (e) {
      toast.error((e as Error).message);
    }
  }

  async function handleCopyImage() {
    try {
      if (typeof ClipboardItem === "undefined" || !navigator.clipboard?.write) {
        throw new Error("no-clipboard");
      }
      await navigator.clipboard.write([new ClipboardItem({ "image/png": getPng() })]);
      setCopiedImg(true);
      toast.success("Card copied to clipboard");
    } catch {
      await handleSave();
    }
  }

  const hasPrice = props.data.hasLivePrice ?? true;
  const tweetText = encodeURIComponent(
    hasPrice
      ? `${formatSignedPct(props.data.pnlPct)} on $${props.data.symbol} (${ch.label}) via confidential.unrlzd.near`
      : `Holding $${props.data.symbol} (${ch.label}) via confidential.unrlzd.near`,
  );
  const xIntent = `https://x.com/intent/tweet?text=${tweetText}`;

  return (
    <motion.div
      className="mvp-share-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      data-testid="share-pnl-modal"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.16, ease: "easeOut" }}
      onClick={(e) => {
        if (e.target === e.currentTarget) props.onClose();
      }}
    >
      <motion.div
        className="mvp-share-dialog"
        initial={{ opacity: 0, scale: 0.96, y: 6 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        exit={{ opacity: 0, scale: 0.97, y: 4 }}
        transition={{ duration: 0.18, ease: [0.23, 1, 0.32, 1] }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mvp-share-head">
          <h2 id={titleId} className="mvp-share-h">
            Share {props.data.symbol} {props.data.status === "OPEN" ? "position" : "trade"}
          </h2>
          <button type="button" className="mvp-share-close" aria-label="Close" onClick={props.onClose}>
            <X size={15} />
          </button>
        </div>

        <div className="mvp-share-stack">
          {/* 16:9 Authentic UNRLZD Direction A Halftone Dot Plate */}
          <div className="mvp-share-cardbox">
            <canvas
              ref={canvasRef}
              width={CARD_W * CARD_SCALE}
              height={CARD_H * CARD_SCALE}
              className="mvp-share-canvas"
              data-testid="share-pnl-canvas"
              data-ready={live}
              data-cast={castSet}
              data-char={fig?.key ?? ""}
              data-icon={assets.icon ? "image" : "avatar"}
              data-chain-icon={assets.chainIcon ? "svg" : "none"}
            />
          </div>

          {/* Sleek Compact Horizontal Cast Strip Below Preview */}
          <fieldset className="mvp-share-field" aria-label="Dot-art character">
            <div className="mvp-share-castbar">
              <div className="mvp-share-casttabs" role="tablist" aria-label="Character cast">
                <button
                  type="button"
                  role="tab"
                  aria-selected={castSet === "memes"}
                  data-testid="share-cast-tab-memes"
                  className={`mvp-share-casttab ${castSet === "memes" ? "active" : ""}`}
                  onClick={() => switchCast("memes")}
                >
                  Memes
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={castSet === "anime"}
                  data-testid="share-cast-tab-anime"
                  className={`mvp-share-casttab ${castSet === "anime" ? "active" : ""}`}
                  onClick={() => switchCast("anime")}
                >
                  Crew
                </button>
              </div>

              <span className="mvp-share-pickname" data-testid="share-pick-label">
                {pickLabel(castSet, charId)}
              </span>

              <label
                className={`mvp-share-none ${charId === NONE ? "on" : ""}`}
                title="No character (halftone dot field only)"
                data-testid="share-tile-none"
              >
                <input
                  type="radio"
                  name={`${titleId}-char`}
                  value={NONE}
                  checked={charId === NONE}
                  onChange={() => pick(NONE)}
                />
                <span>None</span>
              </label>
            </div>

            <div className="mvp-share-strip" ref={stripRef}>
              {members.map((m) => (
                <label
                  key={`${castSet}-${m.id}`}
                  className={`mvp-share-tile ${charId === m.id ? "on" : ""}`}
                  title={castSet === "anime" ? `${m.name} · ${m.note}` : m.name}
                  data-testid={`share-tile-${m.id}`}
                >
                  <input
                    type="radio"
                    name={`${titleId}-char`}
                    value={m.id}
                    checked={charId === m.id}
                    onChange={() => pick(m.id)}
                    aria-label={m.name}
                  />
                  <img
                    src={thumbSrc(castSet, m.id)}
                    alt=""
                    width={64}
                    height={64}
                    decoding="async"
                  />
                </label>
              ))}
            </div>
          </fieldset>

          {/* Compact Monochrome Action Row (NO Copy link button) */}
          <div className="mvp-share-footer">
            <button
              type="button"
              role="switch"
              aria-checked={hideAmounts}
              className="mvp-share-switchrow"
              onClick={() => setHideAmounts((h) => !h)}
            >
              <span className="mvp-share-switchlbl">
                {hideAmounts ? <EyeOff size={14} /> : <Eye size={14} />}
                <span>Hide amounts</span>
              </span>
              <span className="mvp-share-switch" data-on={hideAmounts}>
                <span />
              </span>
            </button>

            <div className="mvp-share-btnrow">
              <button
                type="button"
                className="mvp-share-sec"
                disabled={!live}
                onClick={() => void handleCopyImage()}
              >
                {copiedImg ? <Check size={14} /> : <Copy size={14} />}
                <span>{copiedImg ? "Copied" : "Copy image"}</span>
              </button>
              <button
                type="button"
                className="mvp-share-sec"
                disabled={!live}
                onClick={() => void handleSave()}
              >
                <Download size={14} />
                <span>Download PNG</span>
              </button>
              <a
                href={xIntent}
                target="_blank"
                rel="noopener noreferrer"
                className="mvp-share-primary"
              >
                Share on X
              </a>
            </div>
          </div>
        </div>
      </motion.div>
    </motion.div>
  );
}
