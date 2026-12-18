import { ed25519 } from "@noble/curves/ed25519.js";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import {
  BorshWriter,
  b58Decode,
  b58Encode,
  bigintToMinBytes,
  bytesToHex,
  checksumEvmAddress,
  concatBytes,
  fromBase64,
  hexToBytes,
  hmac,
  keccak_256,
  readShortVec,
  rlpEncode,
  sha256,
  sha512,
  toBase64,
  utf8ToBytes,
} from "../encoding.js";
import type { ChainId, RailAccount, SignedFarIntent } from "../types.js";

const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const HARDENED_OFFSET = 0x80000000;

function bytesToBigInt(bytes: Uint8Array): bigint {
  return BigInt(`0x${bytesToHex(bytes)}`);
}

function bigIntToBytes32(n: bigint): Uint8Array {
  const hex = n.toString(16).padStart(64, "0");
  return hexToBytes(hex);
}

/** SLIP-0010 Ed25519 hardened hierarchical key derivation (RFC/SLIP-0010). */
export function deriveSlip10Ed25519(seed: Uint8Array, pathSegments: readonly number[]): Uint8Array {
  let I = hmac(sha512, utf8ToBytes("ed25519 seed"), seed);
  let k = I.subarray(0, 32);
  let c = I.subarray(32, 64);

  for (const idx of pathSegments) {
    const hardened = (idx | HARDENED_OFFSET) >>> 0;
    const data = new Uint8Array(37);
    data[0] = 0x00;
    data.set(k, 1);
    new DataView(data.buffer).setUint32(33, hardened, false);
    I = hmac(sha512, c, data);
    k = I.subarray(0, 32);
    c = I.subarray(32, 64);
  }
  return new Uint8Array(k);
}

/** BIP-32 secp256k1 hierarchical key derivation (`m/44'/60'/0'/0/i`). */
export function deriveBip32Secp256k1(
  seed: Uint8Array,
  segments: readonly { index: number; hardened: boolean }[],
): Uint8Array {
  let I = hmac(sha512, utf8ToBytes("Bitcoin seed"), seed);
  let k: Uint8Array = I.subarray(0, 32);
  let c: Uint8Array = I.subarray(32, 64);

  for (const seg of segments) {
    const idx = seg.hardened ? ((seg.index | HARDENED_OFFSET) >>> 0) : (seg.index >>> 0);
    const data = new Uint8Array(37);
    if (seg.hardened) {
      data[0] = 0x00;
      data.set(k, 1);
    } else {
      const pubCompressed = secp256k1.getPublicKey(k, true);
      data.set(pubCompressed, 0);
    }
    new DataView(data.buffer).setUint32(33, idx, false);
    I = hmac(sha512, c, data);
    const il = bytesToBigInt(I.subarray(0, 32));
    const childNum = (il + bytesToBigInt(k)) % SECP256K1_N;
    if (il >= SECP256K1_N || childNum === 0n) {
      throw new Error("Invalid derived secp256k1 child key");
    }
    k = bigIntToBytes32(childNum);
    c = new Uint8Array(I.subarray(32, 64));
  }
  return new Uint8Array(k);
}

/** Domain-separate arbitrary device root bytes with BlindFill v2 context salt. */
export function expandRootSeed(deviceRoot: Uint8Array, domain = "blindfill-v2-root"): Uint8Array {
  if (deviceRoot.length < 16) throw new Error("Device root secret must be >= 16 bytes");
  return sha512(concatBytes(utf8ToBytes(domain), deviceRoot));
}

export interface DerivedFarSigner {
  readonly account: RailAccount;
  readonly privateKey: Uint8Array;
  readonly publicKeyBytes: Uint8Array;
  readonly path: string;
  signRawPayload(payload: string): SignedFarIntent;
}

/** Derives the user's self-custodial `intents.far` account (`raw_ed25519`, zero public chain link). */
export function deriveFarAccount(deviceRoot: Uint8Array, accountSlot = 0): DerivedFarSigner {
  const seed = expandRootSeed(deviceRoot, "blindfill-v2-far-account");
  const priv = deriveSlip10Ed25519(seed, [44, 397, 2, 0, accountSlot]);
  const pub = ed25519.getPublicKey(priv);
  const publicKey = `ed25519:${b58Encode(pub)}`;
  const accountId = bytesToHex(pub);
  const account: RailAccount = { accountId, publicKey, standard: "raw_ed25519" };
  return {
    account,
    privateKey: priv,
    publicKeyBytes: pub,
    path: `m/44'/397'/2'/0'/${accountSlot}'`,
    signRawPayload(payload: string): SignedFarIntent {
      const sig = ed25519.sign(utf8ToBytes(payload), priv);
      return {
        standard: "raw_ed25519",
        payload,
        public_key: publicKey,
        signature: `ed25519:${b58Encode(sig)}`,
      };
    },
  };
}

export interface DerivedFreshWallet {
  readonly chain: ChainId;
  readonly index: number;
  readonly address: string;
  readonly publicKey: string;
  readonly privateKey: Uint8Array;
  readonly path: string;
}

/**
 * Deterministically derives a brand-new, zero-history per-trade wallet `W_i`
 * on NEAR (`m/44'/397'/1'/0'/i'`), Solana (`m/44'/501'/i'/0'`), or Base/Robinhood/BNB (`m/44'/60'/0'/0/i`).
 */
export function deriveFreshWallet(deviceRoot: Uint8Array, chain: ChainId, index: number): DerivedFreshWallet {
  if (!Number.isInteger(index) || index < 0) throw new Error(`Invalid wallet index: ${index}`);
  const seed = expandRootSeed(deviceRoot, "blindfill-v2-fresh-wallets");

  if (chain === "near") {
    const priv = deriveSlip10Ed25519(seed, [44, 397, 1, 0, index]);
    const pub = ed25519.getPublicKey(priv);
    return {
      chain,
      index,
      address: bytesToHex(pub),
      publicKey: `ed25519:${b58Encode(pub)}`,
      privateKey: priv,
      path: `m/44'/397'/1'/0'/${index}'`,
    };
  }

  if (chain === "solana") {
    const priv = deriveSlip10Ed25519(seed, [44, 501, index, 0]);
    const pub = ed25519.getPublicKey(priv);
    const addr = b58Encode(pub);
    return {
      chain,
      index,
      address: addr,
      publicKey: addr,
      privateKey: priv,
      path: `m/44'/501'/${index}'/0'`,
    };
  }

  // Base, Robinhood, and BNB Chain share EVM secp256k1 BIP-44 derivation (m/44'/60'/0'/0/i)
  const priv = deriveBip32Secp256k1(seed, [
    { index: 44, hardened: true },
    { index: 60, hardened: true },
    { index: 0, hardened: true },
    { index: 0, hardened: false },
    { index, hardened: false },
  ]);
  const pubUncompressed = secp256k1.getPublicKey(priv, false);
  const addrBytes = keccak_256(pubUncompressed.subarray(1)).subarray(12);
  const address = checksumEvmAddress(addrBytes);
  return {
    chain,
    index,
    address,
    publicKey: `0x${bytesToHex(pubUncompressed)}`,
    privateKey: priv,
    path: `m/44'/60'/0'/0/${index}`,
  };
}

/**
 * Signs a Solver-built Solana `VersionedTransaction` (base64) for `signerAddress`
 * without altering any other signer slot (allowing co-signed fee sponsorship).
 */
export function signSolanaVersionedTx(
  txBase64: string,
  signerAddress: string,
  privateKey32: Uint8Array,
): string {
  const raw = fromBase64(txBase64);
  const sigCountInfo = readShortVec(raw, 0);
  const sigCount = sigCountInfo.value;
  const sigStart = sigCountInfo.next;
  const msgOffset = sigStart + sigCount * 64;
  if (msgOffset >= raw.length) throw new Error("Malformed Solana transaction wire bytes");

  const msg = raw.subarray(msgOffset);
  // v0 messages start with 0x80 prefix byte; legacy messages start directly with header
  const headerStart = (msg[0]! & 0x80) !== 0 ? 1 : 0;
  const numRequiredSigs = msg[headerStart]!;
  if (numRequiredSigs !== sigCount) {
    throw new Error(`Signature count mismatch: header=${numRequiredSigs}, wire=${sigCount}`);
  }
  const keysInfo = readShortVec(msg, headerStart + 3);
  const targetPub = b58Decode(signerAddress);
  let signerSlot = -1;
  for (let i = 0; i < Math.min(numRequiredSigs, keysInfo.value); i++) {
    const keyStart = keysInfo.next + i * 32;
    const keySlice = msg.subarray(keyStart, keyStart + 32);
    if (keySlice.every((b, idx) => b === targetPub[idx])) {
      signerSlot = i;
      break;
    }
  }
  if (signerSlot < 0) throw new Error(`Signer ${signerAddress} not found in required tx signers`);

  const sig = ed25519.sign(msg, privateKey32);
  const out = new Uint8Array(raw);
  out.set(sig, sigStart + signerSlot * 64);
  return toBase64(out);
}

export interface NearFunctionCallInput {
  readonly methodName: string;
  readonly argsJson: string;
  readonly gas: bigint;
  readonly deposit: bigint;
}

export interface NearDelegateInput {
  readonly senderId: string;
  readonly publicKey: string;
  readonly nonce: bigint;
  readonly maxBlockHeight: bigint;
  readonly receiverId: string;
  readonly actions: readonly NearFunctionCallInput[];
}

/** NEAR NEP-366 / NEP-461 DelegateAction domain separator: (1 << 30) + 366 = 1073742190. */
export const NEAR_DELEGATE_ACTION_PREFIX = (1 << 30) + 366;

/** Computes the canonical NEAR SHA-256 hash for a Borsh-serialized `DelegateAction`. */
export function computeNearDelegateActionHash(delegateActionBytes: Uint8Array): Uint8Array {
  const prefix = new Uint8Array(4);
  new DataView(prefix.buffer).setUint32(0, NEAR_DELEGATE_ACTION_PREFIX, true);
  return sha256(concatBytes(prefix, delegateActionBytes));
}

/**
 * Builds and signs a NEAR NEP-366 `DelegateAction` for gas-sponsored spot sells
 * from fresh wallet `W` (`0 NEAR` spent by `W`).
 */
export function signNearDelegateAction(
  input: NearDelegateInput,
  privateKey32: Uint8Array,
): { delegateActionBase64: string; signature: string } {
  const pubBytes = b58Decode(input.publicKey.replace(/^ed25519:/, ""));
  if (pubBytes.length !== 32) throw new Error("Expected 32-byte NEAR ed25519 public key");

  const w = new BorshWriter()
    .str(input.senderId)
    .str(input.receiverId)
    .u32(input.actions.length);

  for (const act of input.actions) {
    const argsBytes = utf8ToBytes(act.argsJson);
    // NonDelegateAction::FunctionCall enum tag = 2
    w.u8(2)
      .str(act.methodName)
      .u32(argsBytes.length)
      .raw(argsBytes)
      .u64(act.gas)
      .u128(act.deposit);
  }

  w.u64(input.nonce).u64(input.maxBlockHeight).u8(0).raw(pubBytes);
  const delegateBytes = w.toBytes();

  const hash = computeNearDelegateActionHash(delegateBytes);
  const sig = ed25519.sign(hash, privateKey32);

  return {
    delegateActionBase64: toBase64(delegateBytes),
    signature: `ed25519:${b58Encode(sig)}`,
  };
}

export interface EvmEip1559Tx {
  readonly chainId: number;
  readonly nonce: number;
  readonly maxPriorityFeePerGas: bigint;
  readonly maxFeePerGas: bigint;
  readonly gasLimit: bigint;
  readonly to: string;
  readonly value: bigint;
  readonly data: string;
}

/** Pure EIP-1559 (type 0x02) EVM transaction serializer and local secp256k1 signer. */
export function signEvmTransaction(tx: EvmEip1559Tx, privateKey32: Uint8Array): string {
  const toBytes = tx.to ? hexToBytes(tx.to.replace(/^0x/i, "")) : new Uint8Array(0);
  const dataBytes = tx.data && tx.data !== "0x" ? hexToBytes(tx.data.replace(/^0x/i, "")) : new Uint8Array(0);

  const unsignedFields = [
    bigintToMinBytes(BigInt(tx.chainId)),
    bigintToMinBytes(BigInt(tx.nonce)),
    bigintToMinBytes(tx.maxPriorityFeePerGas),
    bigintToMinBytes(tx.maxFeePerGas),
    bigintToMinBytes(tx.gasLimit),
    toBytes,
    bigintToMinBytes(tx.value),
    dataBytes,
    [], // empty accessList
  ];
  const unsignedRlp = concatBytes(new Uint8Array([0x02]), rlpEncode(unsignedFields));
  const digest = keccak_256(unsignedRlp);
  const sig65 = secp256k1.sign(digest, privateKey32, { prehash: false, format: "recovered" });
  const yParity = BigInt(sig65[0]!);
  const r = bytesToBigInt(sig65.subarray(1, 33));
  const s = bytesToBigInt(sig65.subarray(33, 65));

  const signedFields = [
    ...unsignedFields,
    bigintToMinBytes(yParity),
    bigintToMinBytes(r),
    bigintToMinBytes(s),
  ];
  return `0x${bytesToHex(concatBytes(new Uint8Array([0x02]), rlpEncode(signedFields)))}`;
}
