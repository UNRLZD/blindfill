#!/usr/bin/env node
/**
 * Reproducible institutional monograph PDF generator for the BlindFill Protocol Litepaper.
 *
 * Inputs:
 *   - docs/LITEPAPER.md (canonical verified markdown)
 *   - docs/litepaper/assets/wordmark-dots-ink.svg (official UNRLZD ink-on-paper mark)
 *   - docs/litepaper/diagrams.mjs (4 bespoke vector SVG technical figures + cover halftone plate)
 *
 * Outputs:
 *   - docs/BlindFill-Litepaper.pdf
 *   - apps/poc/public/blindfill-litepaper.pdf (byte-identical copy)
 */

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  renderCoverHalftonePlate,
  renderFigure1Architecture,
  renderFigure2Sequence,
  renderFigure3Rebalancer,
  renderFigure4Latency,
} from "./diagrams.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const MARKDOWN_PATH = path.join(REPO_ROOT, "docs/LITEPAPER.md");
const WORDMARK_PATH = path.join(__dirname, "assets/wordmark-dots-ink.svg");
const OUT_DOCS_PDF = path.join(REPO_ROOT, "docs/BlindFill-Litepaper.pdf");
const OUT_POC_PDF = path.join(REPO_ROOT, "apps/poc/public/blindfill-litepaper.pdf");

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
].filter(Boolean);

function findChrome() {
  for (const p of CHROME_CANDIDATES) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error("Google Chrome executable not found. Set CHROME_PATH.");
}

function escapeHtml(str) {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Formats inline markdown (`code`, **bold**, *italic*) without altering prose words.
 */
function formatInline(text) {
  const tokens = [];
  let cursor = 0;
  const codeRe = /`([^`]+)`/g;
  let match;
  while ((match = codeRe.exec(text)) !== null) {
    if (match.index > cursor) {
      tokens.push({ type: "text", val: text.slice(cursor, match.index) });
    }
    tokens.push({ type: "code", val: match[1] });
    cursor = match.index + match[0].length;
  }
  if (cursor < text.length) {
    tokens.push({ type: "text", val: text.slice(cursor) });
  }

  return tokens
    .map((t) => {
      if (t.type === "code") {
        const ch = escapeHtml(t.val)
          .replace(/&lt;-&gt;/g, '<span class="nowrap">&lt;-&gt;</span>')
          .replace(/-&gt;/g, '<span class="nowrap">-&gt;</span>');
        return `<code>${ch}</code>`;
      }
      let h = escapeHtml(t.val);
      h = h.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
      h = h.replace(/\*([^*]+)\*/g, "<em>$1</em>");
      h = h.replace(/&lt;-&gt;/g, '<span class="nowrap">&lt;-&gt;</span>');
      h = h.replace(/-&gt;/g, '<span class="nowrap">-&gt;</span>');
      return h;
    })
    .join("");
}

/**
 * Splits a markdown table row respecting escaped pipes (`\|`).
 */
function splitTableRow(line) {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const cells = [];
  let cur = "";
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] === "\\" && trimmed[i + 1] === "|") {
      cur += "|";
      i++;
    } else if (trimmed[i] === "|") {
      cells.push(cur.trim());
      cur = "";
    } else {
      cur += trimmed[i];
    }
  }
  cells.push(cur.trim());
  return cells;
}

function isNumericCell(raw) {
  const s = raw.replace(/`/g, "").trim();
  return /^([~+]?\$?[\d,.]+(\s*(ms|s|KB|N|SOL|ETH|NEAR|%))?|\d+|0|all)$/.test(s);
}

function renderTable(lines, tableIndex) {
  const headerCells = splitTableRow(lines[0]);
  const bodyRows = lines.slice(2).map(splitTableRow);
  const colCount = headerCells.length;

  let extraClass = "data-table";
  if (colCount >= 8) extraClass += " data-table-dense";
  else if (tableIndex === 0) extraClass += " data-table-compare";
  else if (tableIndex === 1) extraClass += " data-table-keys";
  else if (tableIndex === 2) extraClass += " data-table-matrix";
  else if (tableIndex === 4) extraClass += " data-table-roundtrip";
  else if (tableIndex === 5) extraClass += " data-table-phases";

  const thead = `<thead><tr>${headerCells
    .map((c) => `<th>${formatInline(c)}</th>`)
    .join("")}</tr></thead>`;

  const tbody = `<tbody>${bodyRows
    .map((row) => {
      const firstClean = row[0].replace(/`/g, "").trim();
      const isSummary = firstClean === "Median" || firstClean.startsWith("BlindFill Protocol");
      const trClass = isSummary ? ' class="row-highlight"' : "";
      const tds = row
        .map((cell, ci) => {
          const numClass = ci > 0 && isNumericCell(cell) ? ' class="num"' : "";
          return `<td${numClass}>${formatInline(cell)}</td>`;
        })
        .join("");
      return `<tr${trClass}>${tds}</tr>`;
    })
    .join("")}</tbody>`;

  return `<div class="table-wrap"><table class="${extraClass}">${thead}${tbody}</table></div>`;
}

function renderFigure(num, title, caption, svgHtml) {
  return `<figure class="tech-figure">
    <div class="figure-frame">${svgHtml}</div>
    <figcaption><span class="fig-num">Figure ${num}.</span> <strong>${escapeHtml(title)}.</strong> ${escapeHtml(caption)}</figcaption>
  </figure>`;
}

/**
 * Renders Section 8 bullet list cleanly as a structured verification ledger table
 * so long Solana signatures and EVM/NEAR hashes wrap cleanly with zero margin clipping.
 */
function renderVerificationArtifacts(items) {
  const expanded = [];
  for (const item of items) {
    // Split compound proof lines like "NEAR Buy Swap: `hash1` | NEAR NEP-366 Gasless Sell: `hash2`"
    const parts = item.split(" | ");
    if (parts.length > 1 && parts.every((p) => p.includes(": "))) {
      expanded.push(...parts);
    } else {
      expanded.push(item);
    }
  }
  const rows = expanded.map((item) => {
    const colonIdx = item.indexOf(": ");
    if (colonIdx === -1) {
      return `<tr><td colspan="2">${formatInline(item)}</td></tr>`;
    }
    const label = item.slice(0, colonIdx);
    const val = item.slice(colonIdx + 2);
    return `<tr><td class="ref-label">${formatInline(label)}</td><td class="ref-val">${formatInline(val)}</td></tr>`;
  });
  return `<div class="table-wrap"><table class="data-table ref-table"><thead><tr><th>Artifact / Network Proof</th><th>Endpoint or Mainnet Hash</th></tr></thead><tbody>${rows.join("")}</tbody></table></div>`;
}

/**
 * Renders a list item, bolding a crisp leading label phrase (ending in a period or colon)
 * in spec lists without changing a single character of text.
 */
function formatListItem(text, boldMode = "none") {
  if (boldMode === "period") {
    // Match up to the first period followed by a space (excluding decimals like 3.5 or 0.002)
    const m = text.match(/^([^.]+(?:\([^)]*\))?\.)(\s+.*)$/);
    if (m) return `<strong class="lead-in">${formatInline(m[1])}</strong>${formatInline(m[2])}`;
  } else if (boldMode === "colon") {
    const m = text.match(/^([^:]+:)(\s+.*)$/);
    if (m) return `<strong class="lead-in">${formatInline(m[1])}</strong>${formatInline(m[2])}`;
  }
  return formatInline(text);
}

function parseAndRenderDocument(md) {
  const lines = md.split(/\r?\n/);

  // Extract Cover Header
  const title = lines[0].replace(/^#\s+/, "").trim();
  const subtitle = lines[2].trim();
  const metaLine = lines[4].trim();

  // Split remaining lines into sections by "## "
  const sections = [];
  let current = null;
  for (let i = 6; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith("## ")) {
      if (current) sections.push(current);
      current = { heading: line.slice(3).trim(), lines: [] };
    } else if (current) {
      current.lines.push(line);
    }
  }
  if (current) sections.push(current);

  const abstractSection = sections.find((s) => s.heading === "Abstract");
  const bodySections = sections.filter((s) => s.heading !== "Abstract");

  const abstractHtml = abstractSection.lines
    .join("\n")
    .trim()
    .split(/\n\n+/)
    .map((p) => `<p>${formatInline(p.trim())}</p>`)
    .join("\n");

  let tableIndex = 0;
  let figure1Inserted = false;
  let figure2Inserted = false;
  let figure3Inserted = false;
  let figure4Inserted = false;

  const bodyHtml = bodySections
    .map((sec) => {
      const mNum = sec.heading.match(/^(\d+)\.\s+(.*)$/);
      const secNum = mNum ? mNum[1].padStart(2, "0") : "";
      const secTitle = mNum ? mNum[2] : sec.heading;
      const isSection8 = secNum === "08";
      const isSection4 = secNum === "04";
      const isSection5 = secNum === "05";
      const isSection7 = secNum === "07";

      const blocks = [];
      let i = 0;
      const sl = sec.lines;
      let currentSubheading = "";

      while (i < sl.length) {
        const line = sl[i].trim();
        if (!line) {
          i++;
          continue;
        }

        // Subheading ###
        if (line.startsWith("### ")) {
          // Insert Figure 1 inside Section 02 right before "Client-Side Deterministic Key Hierarchy"
          if (secNum === "02" && !figure1Inserted && line.includes("Client-Side Deterministic Key Hierarchy")) {
            blocks.push(
              renderFigure(
                1,
                "BlindFill Two-Layer Protocol Architecture",
                "Private cash remains inside NEAR Confidential Intents (intents.far) under SHIELD screening while competitive stateless Fast-Fill Solvers execute public DEX fills from native working float directly into device-derived zero-history wallets W_i across any connected Intents chain.",
                renderFigure1Architecture(),
              ),
            );
            figure1Inserted = true;
          }

          // Insert Figure 2 inside Section 03 right before "3.3 Stealth Split Anti-Clustering"
          if (secNum === "03" && !figure2Inserted && line.includes("3.3 Stealth Split")) {
            blocks.push(
              renderFigure(
                2,
                "Cold Private Entry and Sponsored Exit Sequence",
                "End-to-end message flow across client device, intents.far, Fast-Fill Solver, target chain DEX, and fresh wallet W_i. Private keys never leave the client device; closed-loop HMAC provenance enforces valid exits.",
                renderFigure2Sequence(),
              ),
            );
            figure2Inserted = true;
          }

          // Insert Figure 4 inside Section 07 right before "7.4 Protocol Rollout Phases"
          if (secNum === "07" && !figure4Inserted && line.includes("7.4 Protocol Rollout Phases")) {
            blocks.push(
              renderFigure(
                4,
                "Empirical Mainnet Buy Latency: Phase 1 Measured vs. Phase 2 Projected",
                "Stacked comparison of Layer 1 private settlement plus measured December 9, 2026 live chain confirmation across Base (0.56 s), Robinhood (1.45 s), Solana (1.85 s), and NEAR (7.25 s), excluding 0.99-1.54 s Phase 1 HTTP quote setup. Projected Phase 2 range (0.2-0.4 s WS + measured chain confirm): 0.76-2.25 s across Base, Robinhood, and Solana.",
                renderFigure4Latency(),
              ),
            );
            figure4Inserted = true;
          }

          currentSubheading = line.slice(4).trim();
          blocks.push(`<h3>${formatInline(currentSubheading)}</h3>`);
          i++;
          continue;
        }

        // Table
        if (line.startsWith("|")) {
          const tableLines = [];
          while (i < sl.length && sl[i].trim().startsWith("|")) {
            tableLines.push(sl[i]);
            i++;
          }
          blocks.push(renderTable(tableLines, tableIndex++));
          continue;
        }

        // Ordered list
        if (/^\d+\.\s+/.test(line)) {
          const items = [];
          while (i < sl.length && /^\d+\.\s+/.test(sl[i].trim())) {
            items.push(sl[i].trim().replace(/^\d+\.\s+/, ""));
            i++;
          }
          blocks.push(
            `<ol class="spec-list">${items
              .map((it) => `<li>${formatListItem(it, "period")}</li>`)
              .join("")}</ol>`,
          );
          continue;
        }

        // Unordered list
        if (line.startsWith("- ")) {
          const items = [];
          while (i < sl.length && sl[i].trim().startsWith("- ")) {
            items.push(sl[i].trim().slice(2));
            i++;
          }
          if (isSection8) {
            blocks.push(renderVerificationArtifacts(items));
          } else {
            const boldMode = isSection4 || isSection5 ? "period" : isSection7 ? "colon" : "none";
            blocks.push(
              `<ul class="spec-list">${items
                .map((it) => `<li>${formatListItem(it, boldMode)}</li>`)
                .join("")}</ul>`,
            );
          }

          // Insert Figure 3 right after Parametric Asynchronous Rebalancing bullet list in Section 04
          if (secNum === "04" && !figure3Inserted) {
            blocks.push(
              renderFigure(
                3,
                "Parametric Asynchronous Rebalancing and Solvency Control Loop",
                "Asynchronous reconciliation cycle enforcing low-watermark refills (F_c < W_low toward W_target in bounded chunks [q_min, q_max]), sell-side USDC reserve protection (U_far >= R_sell), live native USD oracle verification (outUsd / refUsd >= r_min), atomic pre-submit persistence, and UTC daily spend caps (C_daily).",
                renderFigure3Rebalancer(),
              ),
            );
            figure3Inserted = true;
          }
          continue;
        }

        // Paragraph
        const paraLines = [line];
        i++;
        while (
          i < sl.length &&
          sl[i].trim() &&
          !sl[i].trim().startsWith("#") &&
          !sl[i].trim().startsWith("|") &&
          !sl[i].trim().startsWith("- ") &&
          !/^\d+\.\s+/.test(sl[i].trim())
        ) {
          paraLines.push(sl[i].trim());
          i++;
        }
        // Look ahead past blank lines: if next block is a table or list, keep intro glued to it
        let nextIdx = i;
        while (nextIdx < sl.length && !sl[nextIdx].trim()) nextIdx++;
        const nextLine = nextIdx < sl.length ? sl[nextIdx].trim() : "";
        const nextIsTableOrList =
          nextLine.startsWith("|") || nextLine.startsWith("- ") || /^\d+\.\s+/.test(nextLine);
        const pClass = nextIsTableOrList ? ' class="keep-with-next"' : "";
        blocks.push(`<p${pClass}>${formatInline(paraLines.join(" "))}</p>`);
      }

      return `<section class="doc-section" data-section="${secNum}">
        <h2 class="section-heading"><span class="sec-num">${secNum}</span><span class="sec-title">${escapeHtml(secTitle)}</span></h2>
        ${blocks.join("\n")}
      </section>`;
    })
    .join("\n");

  if (!figure1Inserted || !figure2Inserted || !figure3Inserted || !figure4Inserted) {
    throw new Error(
      `Missing figure injection(s): f1=${figure1Inserted} f2=${figure2Inserted} f3=${figure3Inserted} f4=${figure4Inserted}`,
    );
  }

  return { title, subtitle, metaLine, abstractHtml, bodyHtml };
}

function loadWordmarkSvg() {
  const raw = fs.readFileSync(WORDMARK_PATH, "utf8");
  // Strip C2PA metadata block for clean inline embedding while preserving all 3,145 vector circles
  return raw
    .replace(/<metadata>[\s\S]*?<\/metadata>/, "")
    .replace("<svg ", '<svg class="cover-wordmark" width="124" height="27" ');
}

function buildHtml(doc) {
  const wordmarkSvg = loadWordmarkSvg();
  const coverHalftoneSvg = renderCoverHalftonePlate();

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>${escapeHtml(doc.title)} · Technical Litepaper v2.2</title>
<link rel="preconnect" href="https://fonts.googleapis.com" />
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Chivo+Mono:wght@400;500;600&family=Schibsted+Grotesk:ital,wght@0,400;0,500;0,600;0,700;1,400&display=swap" />
<style>
  @page {
    size: letter;
    margin: 0.64in 0.72in 0.64in 0.72in;

    @top-left {
      content: "BLINDFILL PROTOCOL · VERSION 2.2";
      font-family: "Chivo Mono", "SF Mono", Menlo, monospace;
      font-size: 6.8pt;
      font-weight: 500;
      letter-spacing: 0.06em;
      color: #737373;
      border-bottom: 0.5pt solid #d4d4d2;
      padding-bottom: 5pt;
      margin-bottom: 8pt;
      vertical-align: bottom;
    }
    @top-right {
      content: "TECHNICAL LITEPAPER";
      font-family: "Chivo Mono", "SF Mono", Menlo, monospace;
      font-size: 6.8pt;
      font-weight: 500;
      letter-spacing: 0.06em;
      color: #737373;
      border-bottom: 0.5pt solid #d4d4d2;
      padding-bottom: 5pt;
      margin-bottom: 8pt;
      vertical-align: bottom;
    }
    @bottom-left {
      content: "UNRLZD · CONFIDENTIAL MULTI-CHAIN SPOT EXECUTION";
      font-family: "Chivo Mono", "SF Mono", Menlo, monospace;
      font-size: 6.8pt;
      letter-spacing: 0.05em;
      color: #737373;
      border-top: 0.5pt solid #d4d4d2;
      padding-top: 5pt;
      margin-top: 8pt;
      vertical-align: top;
    }
    @bottom-right {
      content: "Page " counter(page) " of " counter(pages);
      font-family: "Chivo Mono", "SF Mono", Menlo, monospace;
      font-size: 6.8pt;
      font-weight: 500;
      color: #4a4a4a;
      border-top: 0.5pt solid #d4d4d2;
      padding-top: 5pt;
      margin-top: 8pt;
      vertical-align: top;
    }
  }

  @page :first {
    margin-top: 0.58in;
    margin-bottom: 0.58in;
    @top-left { content: none; border: none; }
    @top-right { content: none; border: none; }
    @bottom-left { content: none; border: none; }
    @bottom-right { content: none; border: none; }
  }

  * {
    box-sizing: border-box;
    -webkit-print-color-adjust: exact !important;
    print-color-adjust: exact !important;
  }

  html, body {
    margin: 0;
    padding: 0;
    background: #ffffff;
    color: #0a0a0a;
    font-family: "Schibsted Grotesk", "Inter", -apple-system, BlinkMacSystemFont, sans-serif;
    font-size: 9pt;
    line-height: 1.46;
    font-kerning: normal;
    text-rendering: optimizeLegibility;
  }

  /* ---- COVER PAGE (PAGE 1) ---- */
  .cover-page {
    position: relative;
    break-after: page;
  }

  .cover-topbar {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    margin-bottom: 13pt;
    min-height: 56pt;
  }

  .cover-brand-col {
    display: flex;
    flex-direction: column;
    gap: 5pt;
    padding-top: 3pt;
  }

  .cover-wordmark {
    display: block;
    width: 124pt;
    height: auto;
  }

  .cover-doc-class {
    font-family: "Chivo Mono", "SF Mono", Menlo, monospace;
    font-size: 7.2pt;
    font-weight: 500;
    letter-spacing: 0.08em;
    color: #737373;
    text-transform: uppercase;
  }

  .cover-halftone {
    display: block;
    width: 158pt;
    height: auto;
    margin-top: -4pt;
    margin-right: -4pt;
  }

  .cover-rule-heavy {
    height: 1.5pt;
    background: #0a0a0a;
    margin: 0 0 18pt 0;
  }

  .cover-title {
    margin: 0 0 7pt 0;
    font-size: 29pt;
    font-weight: 700;
    line-height: 1.06;
    letter-spacing: -0.032em;
    color: #0a0a0a;
  }

  .cover-subtitle {
    margin: 0 0 16pt 0;
    font-size: 12.6pt;
    font-weight: 400;
    line-height: 1.34;
    color: #4a4a4a;
    max-width: 94%;
  }

  .cover-meta-grid {
    display: grid;
    grid-template-columns: 0.85fr 1fr 1.38fr 1.05fr;
    border-top: 0.75pt solid #0a0a0a;
    border-bottom: 0.75pt solid #d4d4d2;
    margin-bottom: 15pt;
  }

  .cover-meta-cell {
    padding: 7pt 10pt;
    border-right: 0.75pt solid #e5e5e3;
  }
  .cover-meta-cell:first-child {
    padding-left: 0;
  }
  .cover-meta-cell:last-child {
    border-right: none;
    padding-right: 0;
  }

  .meta-k {
    font-family: "Chivo Mono", "SF Mono", Menlo, monospace;
    font-size: 6.6pt;
    text-transform: uppercase;
    letter-spacing: 0.07em;
    color: #737373;
    margin-bottom: 2pt;
  }

  .meta-v {
    font-size: 8.5pt;
    font-weight: 600;
    color: #0a0a0a;
    white-space: nowrap;
  }

  /* Verified Mainnet Telemetry Strip */
  .telemetry-block {
    border: 0.75pt solid #d4d4d2;
    background: #f6f6f5;
    margin-bottom: 18pt;
  }

  .telemetry-header {
    padding: 5pt 10.5pt;
    border-bottom: 0.75pt solid #d4d4d2;
    font-family: "Chivo Mono", "SF Mono", Menlo, monospace;
    font-size: 6.8pt;
    font-weight: 600;
    letter-spacing: 0.08em;
    color: #4a4a4a;
    text-transform: uppercase;
    display: flex;
    justify-content: space-between;
  }

  .telemetry-grid {
    display: grid;
    grid-template-columns: repeat(4, 1fr);
  }

  .telemetry-cell {
    padding: 9.5pt 10.5pt 10pt 10.5pt;
    border-right: 0.75pt solid #d4d4d2;
  }
  .telemetry-cell:last-child {
    border-right: none;
  }

  .telemetry-val {
    font-family: "Chivo Mono", "SF Mono", Menlo, monospace;
    font-size: 15.5pt;
    font-weight: 600;
    letter-spacing: -0.025em;
    color: #0a0a0a;
    line-height: 1.15;
    margin-bottom: 3pt;
  }

  .telemetry-lbl {
    font-size: 7.5pt;
    line-height: 1.32;
    color: #4a4a4a;
  }

  /* Abstract on Page 1 */
  .abstract-box {
    border-top: 1.5pt solid #0a0a0a;
    padding-top: 12pt;
  }

  .abstract-title {
    margin: 0 0 8.5pt 0;
    font-family: "Chivo Mono", "SF Mono", Menlo, monospace;
    font-size: 8.2pt;
    font-weight: 600;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: #0a0a0a;
  }

  .abstract-box p {
    margin: 0 0 8.5pt 0;
    font-size: 9.4pt;
    line-height: 1.52;
    color: #1a1a1a;
    text-align: left;
  }

  .abstract-box p:last-child {
    margin-bottom: 0;
  }

  .cover-footnote {
    margin-top: 16pt;
    padding-top: 7.5pt;
    border-top: 0.5pt solid #d4d4d2;
    display: flex;
    justify-content: space-between;
    font-family: "Chivo Mono", "SF Mono", Menlo, monospace;
    font-size: 6.9pt;
    color: #737373;
  }

  /* ---- BODY SECTIONS ---- */
  .doc-section {
    margin-top: 11.5pt;
  }

  .doc-section:first-of-type {
    margin-top: 0;
  }

  h2.section-heading {
    display: flex;
    align-items: baseline;
    gap: 9pt;
    margin: 0 0 6.5pt 0;
    padding-top: 6pt;
    border-top: 1.25pt solid #0a0a0a;
    font-size: 12.2pt;
    font-weight: 700;
    line-height: 1.2;
    letter-spacing: -0.02em;
    color: #0a0a0a;
    break-after: avoid;
    page-break-after: avoid;
  }

  .sec-num {
    font-family: "Chivo Mono", "SF Mono", Menlo, monospace;
    font-size: 9.4pt;
    font-weight: 600;
    color: #525250;
    letter-spacing: 0.02em;
    flex-shrink: 0;
  }

  h3 {
    margin: 9pt 0 4pt 0;
    font-size: 9.8pt;
    font-weight: 700;
    line-height: 1.24;
    letter-spacing: -0.012em;
    color: #0a0a0a;
    break-after: avoid;
    page-break-after: avoid;
  }

  p {
    margin: 0 0 5.4pt 0;
    orphans: 3;
    widows: 3;
  }

  p.keep-with-next {
    break-after: avoid;
    page-break-after: avoid;
  }

  .nowrap {
    white-space: nowrap;
  }

  code {
    font-family: "Chivo Mono", "SF Mono", Menlo, monospace;
    font-size: 7.75pt;
    background: #f4f4f2;
    border: 0.4pt solid #e2e2df;
    padding: 0.4pt 2.4pt;
    border-radius: 1.5pt;
    color: #0a0a0a;
    overflow-wrap: anywhere;
    word-break: break-word;
  }

  /* Lists */
  ol.spec-list, ul.spec-list {
    margin: 3.5pt 0 6.5pt 0;
    padding-left: 15pt;
  }

  ol.spec-list li, ul.spec-list li {
    margin-bottom: 3.8pt;
    padding-left: 2pt;
    break-inside: avoid;
  }

  ol.spec-list li:last-child, ul.spec-list li:last-child {
    margin-bottom: 0;
  }

  .lead-in {
    color: #0a0a0a;
    font-weight: 600;
  }

  /* ---- TABLES ---- */
  .table-wrap {
    margin: 7pt 0 9pt 0;
  }

  table.data-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 7.85pt;
    line-height: 1.35;
    border-top: 1.25pt solid #0a0a0a;
    border-bottom: 1pt solid #0a0a0a;
  }

  table.data-table thead {
    display: table-header-group;
  }

  table.data-table tr {
    break-inside: avoid;
    page-break-inside: avoid;
  }

  table.data-table th {
    background: #f6f6f5;
    color: #0a0a0a;
    font-weight: 700;
    text-align: left;
    padding: 4.2pt 5.5pt;
    border-bottom: 0.85pt solid #0a0a0a;
    vertical-align: bottom;
    font-size: 7.4pt;
    letter-spacing: 0.01em;
  }

  table.data-table td {
    padding: 4pt 5.5pt;
    border-bottom: 0.5pt solid #d4d4d2;
    vertical-align: top;
    color: #1a1a1a;
    overflow-wrap: anywhere;
  }

  table.data-table tbody tr:last-child td {
    border-bottom: none;
  }

  table.data-table td code, table.data-table th code {
    font-size: 7.2pt;
    padding: 0.2pt 1.5pt;
    background: transparent;
    border: none;
  }

  table.data-table td.num {
    font-family: "Chivo Mono", "SF Mono", Menlo, monospace;
    font-variant-numeric: tabular-nums;
    font-size: 7.35pt;
    white-space: nowrap;
  }

  table.data-table tr.row-highlight td {
    background: #f4f4f2;
    font-weight: 600;
    color: #0a0a0a;
    border-top: 0.75pt solid #0a0a0a;
  }

  /* Key Derivation Table (Section 2) */
  table.data-table-keys th:nth-child(1),
  table.data-table-keys td:nth-child(1) { width: 29%; }
  table.data-table-keys th:nth-child(2),
  table.data-table-keys td:nth-child(2) { width: 24%; }
  table.data-table-keys th:nth-child(3),
  table.data-table-keys td:nth-child(3) { width: 24%; white-space: nowrap; }
  table.data-table-keys th:nth-child(4),
  table.data-table-keys td:nth-child(4) { width: 23%; white-space: nowrap; }

  /* Dense 9-column table (Section 6.2) */
  table.data-table-dense {
    font-size: 7.25pt;
  }
  table.data-table-dense th, table.data-table-dense td {
    padding: 4pt 3.8pt;
  }
  table.data-table-dense td:nth-child(1),
  table.data-table-dense td:nth-child(2) {
    white-space: nowrap;
  }
  table.data-table-dense td.num {
    font-size: 7.05pt;
  }

  /* Round-Trip Table (Section 6.3) */
  table.data-table-roundtrip {
    font-size: 7.6pt;
  }
  table.data-table-roundtrip th:nth-child(1),
  table.data-table-roundtrip td:nth-child(1) { width: 13%; white-space: nowrap; }
  table.data-table-roundtrip th:nth-child(2),
  table.data-table-roundtrip td:nth-child(2) { width: 21%; }

  /* Protocol Rollout Phases Table (Section 7.4) */
  table.data-table-phases {
    font-size: 7.6pt;
    line-height: 1.35;
    break-inside: avoid;
    page-break-inside: avoid;
  }
  table.data-table-phases th:nth-child(1),
  table.data-table-phases td:nth-child(1) {
    width: 19%;
    font-weight: 600;
    color: #0a0a0a;
  }
  table.data-table-phases th:nth-child(2),
  table.data-table-phases td:nth-child(2) { width: 27%; }
  table.data-table-phases th:nth-child(3),
  table.data-table-phases td:nth-child(3) { width: 27%; }
  table.data-table-phases th:nth-child(4),
  table.data-table-phases td:nth-child(4) { width: 27%; }

  /* Threat Matrix (Section 5.2) */
  table.data-table-matrix {
    font-size: 7.5pt;
    line-height: 1.34;
  }
  table.data-table-matrix th:nth-child(1),
  table.data-table-matrix td:nth-child(1) {
    width: 17%;
    font-weight: 600;
    color: #0a0a0a;
  }
  table.data-table-matrix th:nth-child(2),
  table.data-table-matrix td:nth-child(2) {
    width: 31%;
  }
  table.data-table-matrix th:nth-child(3),
  table.data-table-matrix td:nth-child(3) {
    width: 28%;
  }
  table.data-table-matrix th:nth-child(4),
  table.data-table-matrix td:nth-child(4) {
    width: 24%;
  }

  /* Comparison Table (Section 1) */
  table.data-table-compare {
    font-size: 7.6pt;
  }
  table.data-table-compare th:nth-child(1),
  table.data-table-compare td:nth-child(1) {
    width: 20%;
    font-weight: 600;
  }

  /* Verification Artifacts Table (Section 8) */
  table.ref-table {
    font-size: 7.45pt;
    line-height: 1.24;
  }
  table.ref-table th,
  table.ref-table td {
    padding: 2.6pt 5pt;
  }
  table.ref-table td.ref-label {
    width: 34%;
    font-weight: 600;
    color: #0a0a0a;
  }
  table.ref-table td.ref-val {
    width: 66%;
    font-family: "Chivo Mono", "SF Mono", Menlo, monospace;
    font-size: 7.25pt;
    overflow-wrap: anywhere;
    word-break: normal;
  }
  table.ref-table td.ref-val code {
    font-size: 7.25pt;
    padding: 0;
    word-break: normal;
    overflow-wrap: anywhere;
  }

  /* ---- FIGURES ---- */
  figure.tech-figure {
    margin: 7.5pt 0 9pt 0;
    padding: 0;
    break-inside: avoid;
    page-break-inside: avoid;
  }

  .figure-frame {
    width: 100%;
    line-height: 0;
  }

  .figure-frame svg {
    display: block;
    width: 100%;
    height: auto;
  }

  figure.tech-figure figcaption {
    margin-top: 4.5pt;
    font-size: 7.7pt;
    line-height: 1.38;
    color: #4a4a4a;
  }

  figure.tech-figure figcaption .fig-num {
    font-family: "Chivo Mono", "SF Mono", Menlo, monospace;
    font-weight: 600;
    color: #0a0a0a;
    margin-right: 2pt;
  }

  figure.tech-figure figcaption strong {
    color: #0a0a0a;
  }

  /* End colophon on final page */
  .colophon {
    margin-top: 13pt;
    padding-top: 8pt;
    border-top: 1pt solid #0a0a0a;
    display: flex;
    justify-content: space-between;
    font-family: "Chivo Mono", "SF Mono", Menlo, monospace;
    font-size: 7pt;
    color: #525250;
    break-inside: avoid;
  }
</style>
</head>
<body>
  <header class="cover-page">
    <div class="cover-topbar">
      <div class="cover-brand-col">
        ${wordmarkSvg}
        <div class="cover-doc-class">Technical Protocol Litepaper</div>
      </div>
      ${coverHalftoneSvg}
    </div>

    <div class="cover-rule-heavy"></div>

    <h1 class="cover-title">${escapeHtml(doc.title)}</h1>
    <p class="cover-subtitle">${escapeHtml(doc.subtitle)}</p>

    <div class="cover-meta-grid">
      <div class="cover-meta-cell">
        <div class="meta-k">Edition</div>
        <div class="meta-v">Version 2.2</div>
      </div>
      <div class="cover-meta-cell">
        <div class="meta-k">Published</div>
        <div class="meta-v">December 2026</div>
      </div>
      <div class="cover-meta-cell">
        <div class="meta-k">Author</div>
        <div class="meta-v">UNRLZD · unrealized.trade</div>
      </div>
      <div class="cover-meta-cell">
        <div class="meta-k">License</div>
        <div class="meta-v">MIT / Apache-2.0</div>
      </div>
    </div>

    <div class="telemetry-block">
      <div class="telemetry-header">
        <span>Protocol Parameters &amp; Reference</span>
        <span>NEAR INTENTS · SVM · EVM · NEAR · 39+ CHAINS</span>
      </div>
      <div class="telemetry-grid">
        <div class="telemetry-cell">
          <div class="telemetry-val">$0.000</div>
          <div class="telemetry-lbl">Private intents.far clearing fee</div>
        </div>
        <div class="telemetry-cell">
          <div class="telemetry-val">$0</div>
          <div class="telemetry-lbl">Resting Solver custody (two-phase fill)</div>
        </div>
        <div class="telemetry-cell">
          <div class="telemetry-val">39+</div>
          <div class="telemetry-lbl">Reachable Intents chains (5 live ref. impl.)</div>
        </div>
        <div class="telemetry-cell">
          <div class="telemetry-val">7.8 KB</div>
          <div class="telemetry-lbl">Gzipped client SDK (@unrlzd/blindfill)</div>
        </div>
      </div>
    </div>

    <section class="abstract-box">
      <h2 class="abstract-title">Abstract</h2>
      ${doc.abstractHtml}
    </section>

    <div class="cover-footnote">
      <span>Docs &amp; Reference: docs.unrealized.trade/blindfill · confidential.unrealized.trade</span>
      <span>Source: github.com/UNRLZD/blindfill</span>
    </div>
  </header>

  <main>
    ${doc.bodyHtml}
    <div class="colophon">
      <span>UNRLZD · BlindFill Protocol Technical Litepaper v2.2</span>
      <span>Dual-Licensed MIT / Apache-2.0 · December 2026</span>
    </div>
  </main>
</body>
</html>`;
}

function sha256File(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function main() {
  const md = fs.readFileSync(MARKDOWN_PATH, "utf8");
  const doc = parseAndRenderDocument(md);
  const html = buildHtml(doc);

  // Guard: strictly zero em-dashes in rendered monograph
  if (html.includes("\u2014")) {
    throw new Error("Rendered HTML contains an em-dash (U+2014). Remove before printing.");
  }

  const tmpHtml = path.join(os.tmpdir(), `blindfill-litepaper-${process.pid}.html`);
  fs.writeFileSync(tmpHtml, html, "utf8");

  const chrome = findChrome();
  fs.mkdirSync(path.dirname(OUT_DOCS_PDF), { recursive: true });
  fs.mkdirSync(path.dirname(OUT_POC_PDF), { recursive: true });

  try {
    execFileSync(
      chrome,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-sandbox",
        "--no-pdf-header-footer",
        "--virtual-time-budget=10000",
        `--print-to-pdf=${OUT_DOCS_PDF}`,
        `file://${tmpHtml}`,
      ],
      { stdio: "pipe" },
    );
  } finally {
    fs.rmSync(tmpHtml, { force: true });
  }

  fs.copyFileSync(OUT_DOCS_PDF, OUT_POC_PDF);

  const hashDocs = sha256File(OUT_DOCS_PDF);
  const hashPoc = sha256File(OUT_POC_PDF);
  if (hashDocs !== hashPoc) {
    throw new Error("Copied PDF hash mismatch between docs/ and apps/poc/public/");
  }

  const stat = fs.statSync(OUT_DOCS_PDF);
  console.log(`Built ${OUT_DOCS_PDF} (${(stat.size / 1024).toFixed(1)} KB)`);
  console.log(`Copied ${OUT_POC_PDF} (sha256=${hashDocs.slice(0, 16)}...)`);
}

main();
