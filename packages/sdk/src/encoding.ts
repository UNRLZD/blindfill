import { hmac } from "@noble/hashes/hmac.js";
import { sha256, sha512 } from "@noble/hashes/sha2.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";

export { bytesToHex, concatBytes, hexToBytes, keccak_256, sha256, sha512, hmac, utf8ToBytes };

const B58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** Encode arbitrary bytes to base58 without external dependencies. */
export function b58Encode(bytes: Uint8Array): string {
  let num = 0n;
  for (const b of bytes) num = (num << 8n) | BigInt(b);
  let out = "";
  while (num > 0n) {
    out = B58_ALPHABET[Number(num % 58n)]! + out;
    num /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = `1${out}`;
  }
  return out || "1";
}

/** Decode base58 string into Uint8Array. Throws on invalid base58 character. */
export function b58Decode(str: string): Uint8Array {
  let num = 0n;
  for (const ch of str) {
    const idx = B58_ALPHABET.indexOf(ch);
    if (idx < 0) throw new Error(`Invalid base58 character: ${ch}`);
    num = num * 58n + BigInt(idx);
  }
  const out: number[] = [];
  while (num > 0n) {
    out.unshift(Number(num & 0xffn));
    num >>= 8n;
  }
  for (const ch of str) {
    if (ch !== "1") break;
    out.unshift(0);
  }
  return new Uint8Array(out);
}

export function toBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") return Buffer.from(bytes).toString("base64");
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

export function fromBase64(b64: string): Uint8Array {
  if (typeof Buffer !== "undefined") return new Uint8Array(Buffer.from(b64, "base64"));
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** EIP-55 mixed-case checksummed address from 20-byte address or 0x-hex string. */
export function checksumEvmAddress(raw: Uint8Array | string): string {
  const hex = (typeof raw === "string" ? raw.replace(/^0x/i, "") : bytesToHex(raw)).toLowerCase();
  if (hex.length !== 40) throw new Error(`Invalid EVM address length: ${hex.length}`);
  const hash = bytesToHex(keccak_256(utf8ToBytes(hex)));
  let out = "0x";
  for (let i = 0; i < 40; i++) {
    out += parseInt(hash[i]!, 16) >= 8 ? hex[i]!.toUpperCase() : hex[i]!;
  }
  return out;
}

/**
 * Expirable versioned nonce matching NEAR Intents (@defuse-protocol/intents-sdk) wire format:
 * magic [0x56, 0x28, 0xf6, 0xc6] | version 0 | salt(4) | deadlineNs u64 LE | startNs u64 LE | rand(7).
 */
export function buildVersionedNonce(saltHex: string, deadlineMs: number, nowMs = Date.now()): string {
  const salt = hexToBytes(saltHex);
  if (salt.length !== 4) throw new Error(`Expected 4-byte hex salt, got ${salt.length} bytes`);
  const buf = new Uint8Array(32);
  buf.set([0x56, 0x28, 0xf6, 0xc6, 0], 0);
  buf.set(salt, 5);
  const dv = new DataView(buf.buffer);
  dv.setBigUint64(9, BigInt(deadlineMs) * 1_000_000n, true);
  dv.setBigUint64(17, BigInt(nowMs) * 1_000_000n, true);
  crypto.getRandomValues(buf.subarray(25, 32));
  return toBase64(buf);
}

/** Minimal Borsh writer for NEAR NEP-366 DelegateAction & Transaction encoding. */
export class BorshWriter {
  private readonly chunks: Uint8Array[] = [];

  u8(v: number): this {
    this.chunks.push(new Uint8Array([v & 0xff]));
    return this;
  }

  u32(v: number): this {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, v >>> 0, true);
    this.chunks.push(b);
    return this;
  }

  u64(v: bigint): this {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigUint64(0, BigInt(v), true);
    this.chunks.push(b);
    return this;
  }

  u128(v: bigint): this {
    const b = new Uint8Array(16);
    const dv = new DataView(b.buffer);
    dv.setBigUint64(0, BigInt(v) & 0xffffffffffffffffn, true);
    dv.setBigUint64(8, BigInt(v) >> 64n, true);
    this.chunks.push(b);
    return this;
  }

  raw(bytes: Uint8Array): this {
    this.chunks.push(bytes);
    return this;
  }

  str(s: string): this {
    const b = utf8ToBytes(s);
    return this.u32(b.length).raw(b);
  }

  toBytes(): Uint8Array {
    return concatBytes(...this.chunks);
  }
}

export type RlpItem = Uint8Array | RlpItem[];

export function bigintToMinBytes(n: bigint): Uint8Array {
  if (n === 0n) return new Uint8Array(0);
  let hex = n.toString(16);
  if (hex.length % 2) hex = `0${hex}`;
  return hexToBytes(hex);
}

function encodeLength(len: number, offset: number): Uint8Array {
  if (len < 56) return new Uint8Array([len + offset]);
  const lenBytes = bigintToMinBytes(BigInt(len));
  return concatBytes(new Uint8Array([offset + 55 + lenBytes.length]), lenBytes);
}

/** Canonical RLP encoder for EIP-1559 EVM transaction serialization. */
export function rlpEncode(item: RlpItem): Uint8Array {
  if (item instanceof Uint8Array) {
    if (item.length === 1 && item[0]! < 0x80) return item;
    return concatBytes(encodeLength(item.length, 0x80), item);
  }
  const encoded = concatBytes(...item.map(rlpEncode));
  return concatBytes(encodeLength(encoded.length, 0xc0), encoded);
}

export function readShortVec(buf: Uint8Array, offset: number): { value: number; next: number } {
  let len = 0;
  let size = 0;
  let pos = offset;
  while (pos < buf.length) {
    const elem = buf[pos++]!;
    len |= (elem & 0x7f) << (size * 7);
    size += 1;
    if ((elem & 0x80) === 0) return { value: len, next: pos };
  }
  throw new Error("Truncated Solana shortvec");
}
