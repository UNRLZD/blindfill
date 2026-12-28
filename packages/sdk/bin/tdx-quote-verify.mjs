import { createHash, createPublicKey, timingSafeEqual, verify, X509Certificate } from "node:crypto";

export const INTEL_SGX_ROOT_CA_FINGERPRINT_256 =
  "44:A0:19:6B:2B:99:F8:89:B8:E1:49:E9:5B:80:7A:35:0E:74:24:96:43:99:E8:85:A7:CB:B8:CC:FA:B6:74:D3";

// Standard ASN.1 DER SubjectPublicKeyInfo prefix for uncompressed EC P-256 (prime256v1) point (65 bytes: 0x04 || x || y)
const P256_SPKI_PREFIX = Buffer.from("3059301306072a8648ce3d020106082a8648ce3d030107034200", "hex");
const ZERO_32 = Buffer.alloc(32, 0);

const QUOTE_HEADER_LEN = 48;
const TD10_BODY_LEN = 584;
const QUOTE_SIGNED_LEN = QUOTE_HEADER_LEN + TD10_BODY_LEN; // 632
const SIG_LEN_OFFSET = QUOTE_SIGNED_LEN; // 632
const SIG_DATA_OFFSET = SIG_LEN_OFFSET + 4; // 636

const TDX_QUOTE_VERSION_4 = 4;
const ATT_KEY_TYPE_ECDSA_256 = 2;
const TEE_TYPE_TDX = 0x00000081;
const CERT_DATA_TYPE_QE_REPORT = 6;
const CERT_DATA_TYPE_PCK_PEM_CHAIN = 5;

const QE_REPORT_LEN = 384;
const QE_REPORT_DATA_OFFSET = 320;
const ECDSA_P256_SIG_LEN = 64;
const ECDSA_P256_PUBKEY_LEN = 64;
const PEM_CERT_RE = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;

function normalizeHex(hex, label) {
  if (typeof hex !== "string") {
    throw new Error(`TDX quote verification failed: ${label} must be a hex string`);
  }
  const clean = hex.replace(/^0x/i, "").trim().toLowerCase();
  if (clean.length === 0 || clean.length % 2 !== 0 || !/^[0-9a-f]+$/.test(clean)) {
    throw new Error(`TDX quote verification failed: invalid hex in ${label}`);
  }
  return clean;
}

function normalizeFingerprint256(fp) {
  if (typeof fp !== "string") return "";
  return fp.replace(/[:\s]/g, "").toUpperCase();
}

function constantTimeHexEqual(aHex, bHex) {
  const a = Buffer.from(aHex, "utf8");
  const b = Buffer.from(bHex, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function assertAllZero(buf, label) {
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] !== 0) {
      throw new Error(
        `TDX quote verification failed: non-zero byte (0x${buf[i].toString(16).padStart(2, "0")}) in ${label} at offset ${i}`,
      );
    }
  }
}

function p256RawXYToPublicKey(xyBytes) {
  if (xyBytes.length !== ECDSA_P256_PUBKEY_LEN) {
    throw new Error(`TDX quote verification failed: expected 64-byte P-256 public key, got ${xyBytes.length}`);
  }
  const spkiDer = Buffer.concat([P256_SPKI_PREFIX, Buffer.from([0x04]), xyBytes]);
  return createPublicKey({ key: spkiDer, format: "der", type: "spki" });
}

function resolveNowMs(now) {
  if (now === undefined) return Date.now();
  if (now instanceof Date) {
    const ms = now.getTime();
    if (!Number.isFinite(ms)) throw new Error("TDX quote verification failed: invalid options.now Date");
    return ms;
  }
  if (typeof now === "number" && Number.isFinite(now)) {
    return now;
  }
  throw new Error("TDX quote verification failed: invalid options.now value");
}

function verifyCertChain(certs, nowMs, trustedRootFingerprints) {
  if (certs.length < 2 || certs.length > 5) {
    throw new Error(
      `TDX quote verification failed: PCK certificate chain must have 2..5 certs, got ${certs.length}`,
    );
  }

  // 1. Validity window check on every certificate
  for (let i = 0; i < certs.length; i++) {
    const cert = certs[i];
    const validFromMs = Date.parse(cert.validFrom);
    const validToMs = Date.parse(cert.validTo);
    if (!Number.isFinite(validFromMs) || !Number.isFinite(validToMs)) {
      throw new Error(`TDX quote verification failed: certificate[${i}] has unparseable validity window`);
    }
    if (nowMs < validFromMs || nowMs > validToMs) {
      throw new Error(
        `TDX quote verification failed: certificate[${i}] (${cert.subject.replace(/\n/g, ", ")}) is outside validity window (${cert.validFrom} .. ${cert.validTo})`,
      );
    }
  }

  // 2. BasicConstraints CA flag checks
  if (certs[0].ca !== false) {
    throw new Error("TDX quote verification failed: PCK leaf certificate must not have CA=true");
  }
  for (let i = 1; i < certs.length; i++) {
    if (certs[i].ca !== true) {
      throw new Error(`TDX quote verification failed: issuer certificate[${i}] must have CA=true`);
    }
  }

  // 3. Adjacent chain link verification
  for (let i = 0; i < certs.length - 1; i++) {
    const child = certs[i];
    const parent = certs[i + 1];
    if (!child.checkIssued(parent)) {
      throw new Error(`TDX quote verification failed: certificate[${i}] was not issued by certificate[${i + 1}]`);
    }
    if (!child.verify(parent.publicKey)) {
      throw new Error(`TDX quote verification failed: certificate[${i}] signature failed against certificate[${i + 1}]`);
    }
  }

  // 4. Root CA self-signature verification
  const root = certs[certs.length - 1];
  if (!root.checkIssued(root) || !root.verify(root.publicKey)) {
    throw new Error("TDX quote verification failed: Root CA certificate self-signature verification failed");
  }

  // 5. Pin Root CA SHA-256 fingerprint
  if (!Array.isArray(trustedRootFingerprints) || trustedRootFingerprints.length === 0) {
    throw new Error("TDX quote verification failed: trustedRootFingerprints must be a non-empty array");
  }
  const normalizedRootFp = normalizeFingerprint256(root.fingerprint256);
  const normalizedTrusted = trustedRootFingerprints.map((fp) => normalizeFingerprint256(fp)).filter((fp) => fp.length === 64);
  if (normalizedTrusted.length === 0) {
    throw new Error("TDX quote verification failed: no valid SHA-256 fingerprints in trustedRootFingerprints");
  }
  const trustedMatch = normalizedTrusted.some((fp) => constantTimeHexEqual(normalizedRootFp, fp));
  if (!trustedMatch) {
    throw new Error(
      `TDX quote verification failed: untrusted Root CA fingerprint ${root.fingerprint256}`,
    );
  }

  const officialIntelFp = normalizeFingerprint256(INTEL_SGX_ROOT_CA_FINGERPRINT_256);
  const intelRootCaVerified = constantTimeHexEqual(normalizedRootFp, officialIntelFp);

  return { root, intelRootCaVerified };
}

/**
 * Cryptographically verifies a raw binary Intel TDX DCAP Quote v4 end-to-end:
 *   1. Binary layout, header fields, bounds checks, and zero-only trailing padding
 *   2. P-256 ECDSA quote signature over Header + TD10 Report Body (bytes 0..632)
 *   3. QE Report Data binding SHA-256(ecdsaAttestationKey || qeAuthData) || 32 zero bytes
 *   4. PCK X.509 certificate chain validity, CA constraints, signatures, and pinned Intel SGX Root CA
 *   5. P-256 ECDSA QE Report signature verified by the PCK leaf public key
 *   6. Cross-check of binary-extracted MRTD, RTMR0..3, and reportData against expected values
 */
export function verifyRawTdxQuoteV4(rawQuoteHex, options = {}) {
  const cleanHex = normalizeHex(rawQuoteHex, "rawQuoteHex");
  const raw = Buffer.from(cleanHex, "hex");

  if (raw.length < SIG_DATA_OFFSET) {
    throw new Error(`TDX quote verification failed: quote too short (${raw.length} bytes, minimum ${SIG_DATA_OFFSET})`);
  }

  // Header (0..48)
  const version = raw.readUInt16LE(0);
  const attKeyType = raw.readUInt16LE(2);
  const teeType = raw.readUInt32LE(4);

  if (version !== TDX_QUOTE_VERSION_4) {
    throw new Error(`TDX quote verification failed: unsupported quote version ${version} (expected 4)`);
  }
  if (attKeyType !== ATT_KEY_TYPE_ECDSA_256) {
    throw new Error(`TDX quote verification failed: unsupported attestation key type ${attKeyType} (expected 2)`);
  }
  if (teeType !== TEE_TYPE_TDX) {
    throw new Error(`TDX quote verification failed: unsupported TEE type 0x${teeType.toString(16)} (expected 0x81)`);
  }

  // TD10 Report Body (48..632)
  // TD_ATTRIBUTES is 8 bytes at body offset 120 (quote offset 168..176):
  //   bit 0 (byte 0 & 0x01) = TD debug mode
  //   bit 29 (byte 3 & 0x20) = TD migratable mode (SEPT_VE_DISABLE/MIGRATABLE)
  const tdAttributes = raw.subarray(168, 176);
  const tdAttributesHex = tdAttributes.toString("hex");
  if ((tdAttributes[0] & 0x01) !== 0) {
    throw new Error("TDX quote verification failed: TD debug mode bit (TD_ATTRIBUTES bit 0) is enabled");
  }
  if ((tdAttributes[3] & 0x20) !== 0) {
    throw new Error("TDX quote verification failed: TD migratable bit (TD_ATTRIBUTES bit 29) is enabled");
  }
  const mrtd = raw.subarray(184, 232).toString("hex");
  const rtmr0 = raw.subarray(376, 424).toString("hex");
  const rtmr1 = raw.subarray(424, 472).toString("hex");
  const rtmr2 = raw.subarray(472, 520).toString("hex");
  const rtmr3 = raw.subarray(520, 568).toString("hex");
  const reportData = raw.subarray(568, 632).toString("hex");

  // Signature Data Length (632..636)
  const sigLen = raw.readUInt32LE(SIG_LEN_OFFSET);
  const sigEnd = SIG_DATA_OFFSET + sigLen;
  if (sigLen < ECDSA_P256_SIG_LEN + ECDSA_P256_PUBKEY_LEN + 6) {
    throw new Error(`TDX quote verification failed: signature data length ${sigLen} too small`);
  }
  if (sigEnd > raw.length) {
    throw new Error(
      `TDX quote verification failed: signature data end ${sigEnd} exceeds quote length ${raw.length}`,
    );
  }

  // Fail closed if any trailing padding bytes beyond 636 + sigLen are non-zero
  if (sigEnd < raw.length) {
    assertAllZero(raw.subarray(sigEnd), "trailing quote padding");
  }

  // Signature Data (636..636+sigLen)
  const ecdsaSig = raw.subarray(636, 700);
  const ecdsaAttestationKey = raw.subarray(700, 764);
  const certDataType = raw.readUInt16LE(764);
  const certDataSize = raw.readUInt32LE(766);

  if (certDataType !== CERT_DATA_TYPE_QE_REPORT) {
    throw new Error(
      `TDX quote verification failed: unsupported certDataType ${certDataType} (expected ${CERT_DATA_TYPE_QE_REPORT})`,
    );
  }
  const certOff = 770;
  const certEnd = certOff + certDataSize;
  if (certEnd > sigEnd) {
    throw new Error(
      `TDX quote verification failed: certData end ${certEnd} exceeds signature data end ${sigEnd}`,
    );
  }
  if (certEnd < sigEnd) {
    assertAllZero(raw.subarray(certEnd, sigEnd), "trailing signature data");
  }

  // Inside QE Report Certification Data (off = 770)
  if (certOff + QE_REPORT_LEN + ECDSA_P256_SIG_LEN + 2 > certEnd) {
    throw new Error("TDX quote verification failed: truncated QE report certification data");
  }
  const qeReport = raw.subarray(certOff, certOff + QE_REPORT_LEN);
  // QE SGX_FLAGS_DEBUG (offset 48, bit 1 = 0x02) must be OFF
  if ((qeReport[48] & 0x02) !== 0) {
    throw new Error("TDX quote verification failed: QE debug mode bit (SGX_FLAGS_DEBUG) is enabled");
  }
  const qeMrSigner = qeReport.subarray(128, 160).toString("hex");
  const qeReportData = qeReport.subarray(QE_REPORT_DATA_OFFSET, QE_REPORT_DATA_OFFSET + 64);
  const qeReportSig = raw.subarray(certOff + QE_REPORT_LEN, certOff + QE_REPORT_LEN + ECDSA_P256_SIG_LEN);
  const qeAuthDataSize = raw.readUInt16LE(certOff + QE_REPORT_LEN + ECDSA_P256_SIG_LEN);

  const qeAuthDataStart = certOff + QE_REPORT_LEN + ECDSA_P256_SIG_LEN + 2;
  const qeAuthDataEnd = qeAuthDataStart + qeAuthDataSize;
  if (qeAuthDataEnd + 6 > certEnd) {
    throw new Error("TDX quote verification failed: qeAuthDataSize exceeds certification data bounds");
  }
  const qeAuthData = raw.subarray(qeAuthDataStart, qeAuthDataEnd);

  // Nested PCK Certificate Chain
  const innerCertType = raw.readUInt16LE(qeAuthDataEnd);
  const innerCertSize = raw.readUInt32LE(qeAuthDataEnd + 2);
  if (innerCertType !== CERT_DATA_TYPE_PCK_PEM_CHAIN) {
    throw new Error(
      `TDX quote verification failed: unsupported innerCertType ${innerCertType} (expected ${CERT_DATA_TYPE_PCK_PEM_CHAIN})`,
    );
  }
  const innerCertStart = qeAuthDataEnd + 6;
  const innerCertEnd = innerCertStart + innerCertSize;
  if (innerCertEnd > certEnd) {
    throw new Error(
      `TDX quote verification failed: innerCertSize end ${innerCertEnd} exceeds certification data end ${certEnd}`,
    );
  }
  if (innerCertEnd < certEnd) {
    assertAllZero(raw.subarray(innerCertEnd, certEnd), "trailing certification data");
  }

  const pemText = raw.subarray(innerCertStart, innerCertEnd).toString("utf8");
  const pemBlocks = pemText.match(PEM_CERT_RE) ?? [];
  if (pemBlocks.length < 2) {
    throw new Error(`TDX quote verification failed: expected >= 2 PEM certificates in PCK chain, found ${pemBlocks.length}`);
  }
  // Ensure no unexpected non-whitespace/non-NUL content outside PEM blocks
  const leftoverPem = pemText.replace(PEM_CERT_RE, "").replace(/[\s\0]+/g, "");
  if (leftoverPem.length > 0) {
    throw new Error("TDX quote verification failed: unexpected trailing data inside PCK PEM certificate chain");
  }

  let certs;
  try {
    certs = pemBlocks.map((pem) => new X509Certificate(pem));
  } catch (err) {
    throw new Error(
      `TDX quote verification failed: invalid X.509 PEM certificate in PCK chain (${err instanceof Error ? err.message : String(err)})`,
    );
  }

  // Crypto Check 1: Verify ECDSA-P256 quote signature over header + TD10 body (bytes 0..632)
  let attKeyObj;
  try {
    attKeyObj = p256RawXYToPublicKey(ecdsaAttestationKey);
  } catch (err) {
    throw new Error(
      `TDX quote verification failed: invalid ECDSA attestation public key (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  const quoteSigValid = verify(
    "sha256",
    raw.subarray(0, QUOTE_SIGNED_LEN),
    { key: attKeyObj, dsaEncoding: "ieee-p1363" },
    ecdsaSig,
  );
  if (!quoteSigValid) {
    throw new Error("TDX quote verification failed: ECDSA quote signature over header+body is invalid");
  }

  // Crypto Check 2: Verify QE reportData binds SHA-256(ecdsaAttestationKey || qeAuthData) + 32 zero bytes
  const expectedQeHash = createHash("sha256").update(ecdsaAttestationKey).update(qeAuthData).digest();
  if (!timingSafeEqual(expectedQeHash, qeReportData.subarray(0, 32))) {
    throw new Error("TDX quote verification failed: QE reportData[0..32] does not match SHA-256(attKey || qeAuthData)");
  }
  if (!timingSafeEqual(qeReportData.subarray(32, 64), ZERO_32)) {
    throw new Error("TDX quote verification failed: QE reportData[32..64] contains non-zero bytes");
  }

  // Crypto Check 3: Verify PCK X.509 certificate chain up to pinned Root CA
  const nowMs = resolveNowMs(options.now);
  const trustedRoots = options.trustedRootFingerprints ?? [INTEL_SGX_ROOT_CA_FINGERPRINT_256];
  const { root, intelRootCaVerified } = verifyCertChain(certs, nowMs, trustedRoots);

  // Pin Intel QE mr_signer whenever verifying against the production Intel SGX Root CA
  const INTEL_QE_MRSIGNER = "dc9e2a7c6f948f17474e34a7fc43ed030f7c1563f1babddf6340c82e0e54a8c5";
  if (intelRootCaVerified && !constantTimeHexEqual(qeMrSigner, INTEL_QE_MRSIGNER)) {
    throw new Error(`TDX quote verification failed: QE mr_signer (${qeMrSigner}) does not match Intel QE signer`);
  }

  // Crypto Check 4: Verify QE Report signature with PCK leaf public key
  const qeSigValid = verify(
    "sha256",
    qeReport,
    { key: certs[0].publicKey, dsaEncoding: "ieee-p1363" },
    qeReportSig,
  );
  if (!qeSigValid) {
    throw new Error("TDX quote verification failed: QE report signature failed against PCK leaf certificate");
  }

  // Crypto Check 5: Cross-check binary-extracted fields against expected/JSON values
  const rtmrs = { rtmr0, rtmr1, rtmr2, rtmr3 };

  if (options.expectedMrtd !== undefined) {
    const expectedMrtd = normalizeHex(options.expectedMrtd, "expectedMrtd");
    if (expectedMrtd.length !== 96 || !constantTimeHexEqual(mrtd, expectedMrtd)) {
      throw new Error(`TDX quote verification failed: binary MRTD (${mrtd}) does not match expected MRTD (${expectedMrtd})`);
    }
  }

  if (options.expectedReportData !== undefined) {
    const expectedReportData = normalizeHex(options.expectedReportData, "expectedReportData");
    if (expectedReportData.length !== 128 || !constantTimeHexEqual(reportData, expectedReportData)) {
      throw new Error(
        `TDX quote verification failed: binary reportData (${reportData}) does not match expected reportData (${expectedReportData})`,
      );
    }
  } else if (!timingSafeEqual(raw.subarray(600, 632), ZERO_32)) {
    throw new Error("TDX quote verification failed: binary reportData[32..64] contains non-zero bytes");
  }

  if (options.expectedRtmrs !== undefined && options.expectedRtmrs !== null) {
    if (typeof options.expectedRtmrs !== "object") {
      throw new Error("TDX quote verification failed: expectedRtmrs must be an object");
    }
    for (const key of ["rtmr0", "rtmr1", "rtmr2", "rtmr3"]) {
      const expectedVal = options.expectedRtmrs[key];
      if (expectedVal === undefined) {
        throw new Error(`TDX quote verification failed: expectedRtmrs missing ${key}`);
      }
      const normExpected = normalizeHex(expectedVal, `expectedRtmrs.${key}`);
      if (normExpected.length !== 96 || !constantTimeHexEqual(rtmrs[key], normExpected)) {
        throw new Error(
          `TDX quote verification failed: binary ${key} (${rtmrs[key]}) does not match expected ${key} (${normExpected})`,
        );
      }
    }
  }

  return {
    verified: true,
    version: TDX_QUOTE_VERSION_4,
    tdAttributesHex,
    debugMode: false,
    mrtd,
    rtmrs,
    reportData,
    intelRootCaVerified,
    rootCaFingerprint256: root.fingerprint256,
    pckLeafSubject: certs[0].subject,
    pckLeafValidTo: certs[0].validTo,
  };
}
