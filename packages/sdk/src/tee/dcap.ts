/**
 * Unified WebCrypto Intel TDX DCAP Quote v4 verifier (zero external dependencies, works in browsers & Node 22+).
 * Supports both single-pin and dual-pin `[v3, v2]` zero-downtime enclave cutover allowlists.
 */
import { SUPPORTED_CHAINS, type AttestationReport, type ChainId } from "../types.js";

export type TdxCheckId = "chip" | "closed" | "code" | "keys";

export interface TdxPinConfig {
  readonly appId: string;
  readonly mrtd: string;
  readonly rtmr0: string;
  readonly rtmr1: string;
  readonly rtmr2: string;
  /** Single pinned composeHash or allowlist of accepted composeHashes (e.g. [v3, v2] during cutover). */
  readonly composeHash: string | readonly string[];
  /** Single pinned RTMR3 or allowlist of accepted RTMR3s (paired by index or allowlist during cutover). */
  readonly rtmr3: string | readonly string[];
}

export interface TdxDcapVerificationResult {
  readonly ok: Readonly<Record<TdxCheckId, boolean>>;
  readonly verified: boolean;
  readonly mrtd: string;
  readonly rtmr3: string;
  readonly bound: string;
  readonly worked: string;
  readonly chainAddresses: Readonly<Record<string, string>>;
}

const HEX_RE = /^[0-9a-f]+$/i;
const INTEL_ROOT =
  "0ba9c4c0c0c86193a3fe23d6b02cda10a8bbd4e88e48b4458561a36e705525f567918e2edc88e40d860bd0cc4ee26aacc988e505a953558c453f6b0904ae7394";
const INTEL_SIGNER = "dc9e2a7c6f948f17474e34a7fc43ed030f7c1563f1babddf6340c82e0e54a8c5";
const P256_SPKI_PREFIX = "3059301306072a8648ce3d020106082a8648ce3d03010703420004";
const ECDSA_SHA256_ALG = "300a06082a8648ce3d040302";
const OID_BASIC_CONSTRAINTS = "0603551d13";

const hexOf = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const normHex = (v: string | null | undefined): string => (v ?? "").replace(/^0x/i, "").trim().toLowerCase();
const bytesOf = (hex: string): Uint8Array<ArrayBuffer> => {
  const clean = normHex(hex);
  if (!clean || clean.length % 2 !== 0 || !HEX_RE.test(clean)) return new Uint8Array(0) as Uint8Array<ArrayBuffer>;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out as Uint8Array<ArrayBuffer>;
};
const same = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((v, i) => v === b[i]);
const allZero = (b: Uint8Array): boolean => b.every((v) => v === 0);
const sha256 = async (b: Uint8Array<ArrayBuffer>) => new Uint8Array(await crypto.subtle.digest("SHA-256", b));

function toLowerList(v: string | readonly string[]): string[] {
  return (Array.isArray(v) ? v : [v]).map((s) => normHex(s)).filter(Boolean);
}

async function signed(key: Uint8Array<ArrayBuffer>, sig: Uint8Array<ArrayBuffer>, what: Uint8Array<ArrayBuffer>): Promise<boolean> {
  if (key.length !== 64 || sig.length !== 64) return false;
  const k = await crypto.subtle.importKey("raw", Uint8Array.of(4, ...key), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  return crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, k, sig, what);
}

interface DerNode {
  tag: number;
  start: number;
  from: number;
  to: number;
}

function derNode(b: Uint8Array, at: number, expectedTag?: number): DerNode {
  if (at < 0 || at + 2 > b.length) throw new Error("der bounds");
  const tag = b[at]!;
  if (expectedTag !== undefined && tag !== expectedTag) throw new Error("der tag");
  const firstLen = b[at + 1]!;
  let from = at + 2;
  let len = firstLen;
  if (firstLen === 0x80) throw new Error("der indefinite");
  if (firstLen > 0x80) {
    const count = firstLen - 0x80;
    if (count > 4 || at + 2 + count > b.length) throw new Error("der length");
    if (b[at + 2] === 0) throw new Error("der non-minimal prefix");
    len = 0;
    for (let i = 0; i < count; i++) len = len * 256 + b[at + 2 + i]!;
    if (len < 128) throw new Error("der non-minimal");
    from = at + 2 + count;
  }
  const to = from + len;
  if (to < from || to > b.length) throw new Error("der overflow");
  return { tag, start: at, from, to };
}

function parseAsn1TimeMs(node: DerNode, b: Uint8Array): number {
  const s = new TextDecoder("ascii", { fatal: true }).decode(b.slice(node.from, node.to));
  let y: number, m: number, d: number, hh: number, mm: number, ss: number;
  if (node.tag === 0x17) {
    const match = /^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/.exec(s);
    if (!match) throw new Error("der utctime");
    const yy = Number(match[1]);
    y = yy >= 50 ? 1900 + yy : 2000 + yy;
    [m, d, hh, mm, ss] = match.slice(2).map(Number) as [number, number, number, number, number];
  } else if (node.tag === 0x18) {
    const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/.exec(s);
    if (!match) throw new Error("der gentime");
    [y, m, d, hh, mm, ss] = match.slice(1).map(Number) as [number, number, number, number, number, number];
  } else {
    throw new Error("der time tag");
  }
  const ms = Date.UTC(y, m - 1, d, hh, mm, ss);
  const dt = new Date(ms);
  if (
    dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d ||
    dt.getUTCHours() !== hh || dt.getUTCMinutes() !== mm || dt.getUTCSeconds() !== ss
  ) throw new Error("der time range");
  return ms;
}

function readDerSigInt(node: DerNode, b: Uint8Array): Uint8Array {
  if (node.tag !== 0x02) throw new Error("sig int tag");
  let raw = b.slice(node.from, node.to);
  if (raw.length === 0 || (raw[0]! & 0x80) !== 0) throw new Error("sig int sign");
  if (raw[0] === 0) {
    if (raw.length === 1 || (raw[1]! & 0x80) === 0) throw new Error("sig int pad");
    raw = raw.slice(1);
  }
  if (raw.length > 32 || allZero(raw)) throw new Error("sig int range");
  const out = new Uint8Array(32);
  out.set(raw, 32 - raw.length);
  return out;
}

function parseBasicConstraintsIsCa(extSeq: DerNode, b: Uint8Array): boolean | null {
  let pos = extSeq.from;
  let found: boolean | null = null;
  let seen = false;
  while (pos < extSeq.to) {
    const ext = derNode(b, pos, 0x30);
    const oid = derNode(b, ext.from, 0x06);
    pos = ext.to;
    if (hexOf(b.slice(oid.start, oid.to)) !== OID_BASIC_CONSTRAINTS) continue;
    if (seen) throw new Error("bc duplicate");
    seen = true;
    let next = derNode(b, oid.to);
    if (next.tag === 0x01) {
      if (next.to - next.from !== 1 || (b[next.from] !== 0xff && b[next.from] !== 0x00)) throw new Error("bc critical");
      next = derNode(b, next.to);
    }
    if (next.tag !== 0x04 || next.to !== ext.to) throw new Error("bc value");
    const bcSeq = derNode(b, next.from, 0x30);
    if (bcSeq.to !== next.to) throw new Error("bc trailing");
    if (bcSeq.from === bcSeq.to) {
      found = false;
      continue;
    }
    const caBool = derNode(b, bcSeq.from, 0x01);
    if (caBool.to - caBool.from !== 1 || (b[caBool.from] !== 0xff && b[caBool.from] !== 0x00)) throw new Error("bc bool");
    found = b[caBool.from] === 0xff;
  }
  return found;
}

function parseCert(b: Uint8Array<ArrayBuffer>) {
  const outer = derNode(b, 0, 0x30);
  if (outer.to !== b.length) throw new Error("cert trailing");
  const tbs = derNode(b, outer.from, 0x30);
  const body = b.slice(tbs.start, tbs.to);
  let pos = tbs.from;
  let field = derNode(b, pos);
  if (field.tag === 0xa0) { pos = field.to; field = derNode(b, pos); }
  if (field.tag !== 0x02) throw new Error("cert serial");
  pos = field.to;
  const tbsSigAlg = derNode(b, pos, 0x30);
  if (hexOf(b.slice(tbsSigAlg.start, tbsSigAlg.to)) !== ECDSA_SHA256_ALG) throw new Error("cert tbs alg");
  pos = tbsSigAlg.to;
  const issuerNode = derNode(b, pos, 0x30);
  const issuerDer = b.slice(issuerNode.start, issuerNode.to);
  pos = issuerNode.to;
  const validityNode = derNode(b, pos, 0x30);
  const notBeforeNode = derNode(b, validityNode.from);
  const notAfterNode = derNode(b, notBeforeNode.to);
  if (notAfterNode.to !== validityNode.to) throw new Error("cert validity trailing");
  const notBeforeMs = parseAsn1TimeMs(notBeforeNode, b);
  const notAfterMs = parseAsn1TimeMs(notAfterNode, b);
  pos = validityNode.to;
  const subjectNode = derNode(b, pos, 0x30);
  const subjectDer = b.slice(subjectNode.start, subjectNode.to);
  pos = subjectNode.to;
  const spkiNode = derNode(b, pos, 0x30);
  const spkiHex = hexOf(b.slice(spkiNode.start, spkiNode.to));
  if (!spkiHex.startsWith(P256_SPKI_PREFIX) || spkiNode.to - spkiNode.start !== 91) throw new Error("cert spki");
  const key = b.slice(spkiNode.start + P256_SPKI_PREFIX.length / 2, spkiNode.to);
  pos = spkiNode.to;
  let isCa: boolean | null = null;
  let seenExt = false;
  while (pos < tbs.to) {
    const opt = derNode(b, pos);
    if (opt.tag === 0xa3) {
      if (seenExt) throw new Error("cert ext duplicate");
      seenExt = true;
      const extSeq = derNode(b, opt.from, 0x30);
      if (extSeq.to !== opt.to) throw new Error("cert ext trailing");
      isCa = parseBasicConstraintsIsCa(extSeq, b);
    }
    pos = opt.to;
  }
  const algNode = derNode(b, tbs.to, 0x30);
  if (hexOf(b.slice(algNode.start, algNode.to)) !== ECDSA_SHA256_ALG) throw new Error("cert alg");
  const bits = derNode(b, algNode.to, 0x03);
  if (bits.to !== outer.to || bits.to - bits.from < 2 || b[bits.from] !== 0) throw new Error("cert sig bits");
  const pair = derNode(b, bits.from + 1, 0x30);
  if (pair.to !== bits.to) throw new Error("cert sig trailing");
  const rNode = derNode(b, pair.from, 0x02);
  const sNode = derNode(b, rNode.to, 0x02);
  if (sNode.to !== pair.to) throw new Error("cert sig int trailing");
  const sig = new Uint8Array(64);
  sig.set(readDerSigInt(rNode, b), 0);
  sig.set(readDerSigInt(sNode, b), 32);
  return { body, key, sig, issuerDer, subjectDer, notBeforeMs, notAfterMs, isCa };
}

async function verifyFromIntelRoot(q: Uint8Array<ArrayBuffer>, nowMs: number): Promise<boolean> {
  if (q.byteLength < 1226) return false;
  const at = new DataView(q.buffer, q.byteOffset, q.byteLength);
  if (at.getUint16(0, true) !== 4 || at.getUint16(2, true) !== 2 || at.getUint32(4, true) !== 0x81) return false;
  const sigDataLen = at.getUint32(632, true);
  const sigEnd = 636 + sigDataLen;
  if (sigDataLen < 584 || sigEnd > q.byteLength) return false;
  if (sigEnd < q.byteLength && !allZero(q.slice(sigEnd))) return false;
  if (at.getUint16(764, true) !== 6) return false;
  if (770 + at.getUint32(766, true) !== sigEnd) return false;
  const key = q.slice(700, 764);
  const maker = q.slice(770, 1154);
  const extra = at.getUint16(1218, true);
  const certsAt = 1220 + extra;
  if (certsAt + 6 > sigEnd) return false;
  if (at.getUint16(certsAt, true) !== 5) return false;
  const certEnd = certsAt + 6 + at.getUint32(certsAt + 2, true);
  if (certEnd !== sigEnd) return false;
  if (((maker[48] ?? 2) & 0x02) !== 0) return false;
  if (!allZero(maker.slice(352, 384)) || !allZero(q.slice(600, 632))) return false;
  const text = new TextDecoder("ascii", { fatal: true }).decode(q.slice(certsAt + 6, certEnd));
  const pemMatches = [...text.matchAll(/-----BEGIN CERTIFICATE-----([^-]+)-----END CERTIFICATE-----/g)];
  if (pemMatches.length !== 3) return false;
  const chain = pemMatches.map((m) =>
    parseCert(Uint8Array.from(atob((m[1] ?? "").replace(/\s/g, "")), (c) => c.charCodeAt(0))),
  );
  const [chip, between, root] = chain;
  if (!chip || !between || !root) return false;
  for (const cert of chain) {
    if (nowMs < cert.notBeforeMs || nowMs > cert.notAfterMs) return false;
  }
  if (chip.isCa === true || between.isCa !== true || root.isCa !== true) return false;
  if (!same(chip.issuerDer, between.subjectDer) || !same(between.issuerDer, root.subjectDer) || !same(root.issuerDer, root.subjectDer)) {
    return false;
  }
  const vouched = await sha256(Uint8Array.of(...key, ...q.slice(1220, certsAt)));
  const each = await Promise.all([
    signed(key, q.slice(636, 700), q.slice(0, 632)),
    same(vouched, maker.slice(320, 352)),
    hexOf(maker.slice(128, 160)) === INTEL_SIGNER,
    signed(chip.key, q.slice(1154, 1218), maker),
    signed(between.key, chip.sig, chip.body),
    signed(root.key, between.sig, between.body),
    signed(root.key, root.sig, root.body),
    hexOf(root.key) === INTEL_ROOT,
  ]);
  return each.every(Boolean);
}

/**
 * Cryptographically verifies an Intel TDX DCAP Quote v4 report against single or dual-pin `[v3, v2]` release pins.
 * Returns only the 5 bound `chainAddresses` (never passes through unbound server keys).
 */
export async function verifyTdxQuoteDcap(
  a: AttestationReport,
  pins: TdxPinConfig,
  nowMs = Date.now(),
): Promise<TdxDcapVerificationResult> {
  const bytes = bytesOf(a.rawQuoteHex ?? "");
  const hasBody = bytes.length >= 632;
  const hasQe = bytes.length >= 1154;
  const part = (from: number, n: number) => (bytes.length >= from + n ? hexOf(bytes.slice(from, from + n)) : "");
  const mrtd = hasBody ? part(184, 48) : "";
  const rtmr0 = hasBody ? part(376, 48) : "";
  const rtmr1 = hasBody ? part(424, 48) : "";
  const rtmr2 = hasBody ? part(472, 48) : "";
  const rtmr3 = hasBody ? part(520, 48) : "";
  const bound = hasBody ? part(568, 32) : "";

  const tlsHash = typeof a.tlsPubkeySha256 === "string" ? a.tlsPubkeySha256 : "";
  const tlsOk = /^[0-9a-f]{64}$/.test(tlsHash);
  const addrs = a.chainAddresses && typeof a.chainAddresses === "object" ? a.chainAddresses : null;
  const wallets = addrs ? SUPPORTED_CHAINS.map((c) => `${c}:${addrs[c as ChainId] ?? ""}`).join("|") : "";
  const worked =
    tlsOk && addrs && typeof a.solverFarId === "string" && a.solverFarId.trim()
      ? hexOf(await sha256(new TextEncoder().encode(tlsHash + a.solverFarId + wallets)))
      : "";

  const metaRtmr0 = normHex(a.rtmrs?.rtmr0 ?? a.rtmrs?.["0"]);
  const metaRtmr1 = normHex(a.rtmrs?.rtmr1 ?? a.rtmrs?.["1"]);
  const metaRtmr2 = normHex(a.rtmrs?.rtmr2 ?? a.rtmrs?.["2"]);
  const metaRtmr3 = normHex(a.rtmrs?.rtmr3 ?? a.rtmrs?.["3"]);
  const metaMrtd = normHex(a.measurementSha384);
  const metaCompose = normHex(a.composeHash);
  const metaAppId = normHex(a.appId);
  const metaReportData = normHex(a.reportDataHex);
  const reportDataTailZero = hasBody && allZero(bytes.slice(600, 632));
  const reportDataMetaOk =
    Boolean(bound) &&
    (metaReportData.length === 64 || (metaReportData.length === 128 && /^0+$/.test(metaReportData.slice(64)))) &&
    metaReportData.slice(0, 64) === bound;

  const allowedComposes = toLowerList(pins.composeHash);
  const allowedRtmr3s = toLowerList(pins.rtmr3);
  // Pair-check when both arrays have matching length (prevents mixing v3 composeHash with v2 rtmr3)
  const releaseMatch =
    allowedComposes.length > 0 &&
    allowedRtmr3s.length > 0 &&
    (allowedComposes.length === allowedRtmr3s.length
      ? allowedComposes.some((c, i) => metaCompose === c && rtmr3 === allowedRtmr3s[i])
      : allowedComposes.includes(metaCompose) && allowedRtmr3s.includes(rtmr3));

  const boundChainAddresses: Record<string, string> = {};
  if (addrs) {
    for (const c of SUPPORTED_CHAINS) {
      const v = addrs[c];
      if (typeof v === "string" && v.trim()) boundChainAddresses[c] = v.trim();
    }
  }

  const ok: Record<TdxCheckId, boolean> = {
    chip: hasBody && (await verifyFromIntelRoot(bytes, nowMs).catch(() => false)),
    closed:
      hasBody &&
      hasQe &&
      ((bytes[168] ?? 1) & 1) === 0 &&
      ((bytes[171] ?? 0x20) & 0x20) === 0 &&
      ((bytes[770 + 48] ?? 2) & 0x02) === 0,
    code:
      a.mode === "phase2-intel-tdx" &&
      a.teeVerified === true &&
      mrtd === normHex(pins.mrtd) &&
      rtmr0 === normHex(pins.rtmr0) &&
      rtmr1 === normHex(pins.rtmr1) &&
      rtmr2 === normHex(pins.rtmr2) &&
      releaseMatch &&
      metaMrtd === mrtd &&
      metaRtmr0 === rtmr0 &&
      metaRtmr1 === rtmr1 &&
      metaRtmr2 === rtmr2 &&
      metaRtmr3 === rtmr3 &&
      metaAppId === normHex(pins.appId),
    keys: Boolean(bound && worked && reportDataTailZero && bound === worked && reportDataMetaOk),
  };

  return {
    ok,
    verified: ok.chip && ok.closed && ok.code && ok.keys,
    mrtd,
    rtmr3,
    bound,
    worked,
    chainAddresses: boundChainAddresses,
  };
}
