/**
 * Strict client-side pre-sign verification for multi-chain sells in apps/poc.
 * Pins destination to the live hardware-verified enclave chain address (never trusts localStorage),
 * validates Solana VersionedTransaction wire bytes, enforces per-chain EVM router allowlists and
 * exact ERC-20 `approve(spender, amount <= amountIn)` calldata decoding, and validates NEAR DelegateActions.
 */
import {
  b58Encode,
  fromBase64,
  signEvmTransaction,
  signNearDelegateAction,
  signSolanaVersionedTx,
  type ChainId,
  type DerivedFreshWallet,
  type SellPrepareResponse,
  type SellSubmitRequest,
} from "@unrlzd/blindfill";

const REF_ROUTER = "v2.ref-finance.near";
const EVM_ADDR_RE = /^0x[0-9a-f]{40}$/i;

const ALLOWED_EVM_ROUTERS: Readonly<Record<"base" | "robinhood" | "bnb", ReadonlySet<string>>> = {
  base: new Set([
    "0x5567954cd026cebfe486062cb75848e0f1c12e58",
    "0xf5042e6ffac5a625d4e7848e0b01373d8eb9e222",
    "0xcf77a3ba9a5ca399b7c97c74d54e5b1beb874e43",
    "0x2626664c2603336e57b271c5c0b26f421741e481",
  ]),
  robinhood: new Set([
    "0x5567954cd026cebfe486062cb75848e0f1c12e58",
    "0xf5042e6ffac5a625d4e7848e0b01373d8eb9e222",
    "0x03ce954107b1a675826b33b310218913841d5052",
  ]),
  bnb: new Set([
    "0x5567954cd026cebfe486062cb75848e0f1c12e58",
    "0xf5042e6ffac5a625d4e7848e0b01373d8eb9e222",
    "0x5c952063c7fc8610ffdb798152d69f0b9550762b",
    "0x10ed43c718714eb63d5aa57b78b54704e256024e",
    "0x13f4ea83d0bd40e75c8222255bc855a974568dd4",
  ]),
};

const SOLANA_SYSTEM_PROGRAM = "11111111111111111111111111111111";
const SOLANA_PUMP_PROGRAM = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
const SOLANA_TOKEN_PROGRAMS = new Set([
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
]);
const MAX_PUMP_UVA_RENT_LAMPORTS = 1_346_200n;
const MAX_BNB_SWEEP_WEI = 5_000_000_000_000_000_000n;
const MAX_DUST_SWEEP_WEI: Readonly<Record<"base" | "robinhood" | "bnb", bigint>> = {
  base: 250_000_000_000_000n,
  robinhood: 250_000_000_000_000n,
  bnb: MAX_BNB_SWEEP_WEI,
};

function readCompactU16(bytes: Uint8Array, offset: number): { value: number; next: number } {
  let value = 0;
  let shift = 0;
  let pos = offset;
  for (let i = 0; i < 3; i++) {
    if (pos >= bytes.length) throw new Error("Truncated Solana wire data");
    const byte = bytes[pos++] ?? 0;
    value |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value, next: pos };
    shift += 7;
  }
  throw new Error("Invalid Solana compact-u16");
}

/**
 * Decodes and validates a Solana VersionedTransaction (V0 or legacy) before signing:
 * - fee payer MUST be the attested destination address
 * - wallet W MUST be a non-payer required signer
 * - NO SystemProgram instruction may debit/modify wallet W except bounded Pump.fun UVA rent reclaim to attested destination
 * - NO SPL Token / Token-2022 Approve (4), SetAuthority (6), Burn (8), CloseAccount (9), ApproveChecked (13), or BurnChecked (15) may act on wallet W
 *   (CloseAccount (9) is permitted ONLY when destination === attested solver and authority === W for full-exit ATA rent reclaim)
 * - SPL Transfer (3) / TransferChecked (12) / TransferCheckedWithFee (26,1) acting on W must transfer <= amountIn
 */
export function verifySolanaSellTx(
  txBase64: string,
  walletAddressW: string,
  expectedDestination: string,
  opts?: { readonly tokenAddress?: string; readonly amountIn?: string },
): void {
  if (typeof txBase64 !== "string" || !txBase64.trim()) {
    throw new Error("Missing Solana transaction bytes");
  }
  if (!expectedDestination) {
    throw new Error("Missing verified Solana destination");
  }
  const raw = fromBase64(txBase64);
  const sigCountInfo = readCompactU16(raw, 0);
  const sigCount = sigCountInfo.value;
  const msgOffset = sigCountInfo.next + sigCount * 64;
  if (sigCount < 1 || msgOffset >= raw.length) {
    throw new Error("Malformed Solana transaction");
  }

  const msg = raw.subarray(msgOffset);
  let pos = 0;
  const firstByte = msg[0] ?? 0;
  if ((firstByte & 0x80) !== 0) {
    const version = firstByte & 0x7f;
    if (version !== 0) throw new Error("Unsupported Solana transaction version");
    pos = 1;
  }
  if (pos + 3 > msg.length) throw new Error("Truncated Solana header");
  const numRequiredSignatures = msg[pos] ?? 0;
  pos += 3;
  if (numRequiredSignatures !== sigCount) {
    throw new Error("Solana signature count mismatch");
  }

  const keysInfo = readCompactU16(msg, pos);
  pos = keysInfo.next;
  if (keysInfo.value < numRequiredSignatures || pos + keysInfo.value * 32 > msg.length) {
    throw new Error("Truncated Solana account keys");
  }
  const staticKeys: string[] = [];
  for (let i = 0; i < keysInfo.value; i++) {
    staticKeys.push(b58Encode(msg.subarray(pos, pos + 32)));
    pos += 32;
  }

  const feePayer = staticKeys[0];
  if (feePayer !== expectedDestination) {
    throw new Error("Solana fee payer mismatch");
  }
  const requiredSigners = staticKeys.slice(0, numRequiredSignatures);
  const walletIndexInTx = requiredSigners.indexOf(walletAddressW);
  if (walletIndexInTx <= 0) {
    throw new Error("Solana signer mismatch");
  }

  if (pos + 32 > msg.length) throw new Error("Truncated Solana blockhash");
  pos += 32;

  const ixCountInfo = readCompactU16(msg, pos);
  pos = ixCountInfo.next;
  const hasPumpProgram = staticKeys.includes(SOLANA_PUMP_PROGRAM);
  let cumulativeTokenOut = 0n;

  for (let i = 0; i < ixCountInfo.value; i++) {
    if (pos >= msg.length) throw new Error("Truncated Solana instruction");
    const programIdIndex = msg[pos++] ?? 255;
    if (programIdIndex >= staticKeys.length) {
      throw new Error("Solana instruction references unknown program");
    }
    const acctInfo = readCompactU16(msg, pos);
    pos = acctInfo.next;
    if (pos + acctInfo.value > msg.length) throw new Error("Truncated Solana instruction accounts");
    const acctIndices = Array.from(msg.subarray(pos, pos + acctInfo.value));
    pos += acctInfo.value;

    const dataInfo = readCompactU16(msg, pos);
    pos = dataInfo.next;
    if (pos + dataInfo.value > msg.length) throw new Error("Truncated Solana instruction data");
    const ixData = msg.subarray(pos, pos + dataInfo.value);
    pos += dataInfo.value;

    const programId = staticKeys[programIdIndex] ?? "";
    if (programId === SOLANA_SYSTEM_PROGRAM && acctIndices[0] === walletIndexInTx) {
      const dv = new DataView(ixData.buffer, ixData.byteOffset, ixData.byteLength);
      const disc = ixData.length >= 4 ? dv.getUint32(0, true) : -1;
      const toIdx = acctIndices[1];
      const toKey = toIdx !== undefined && toIdx < staticKeys.length ? staticKeys[toIdx] : null;
      const lamports = disc === 2 && ixData.length >= 12 ? dv.getBigUint64(4, true) : null;
      const isBoundedPumpReclaim =
        hasPumpProgram &&
        disc === 2 &&
        toKey === expectedDestination &&
        lamports !== null &&
        lamports <= MAX_PUMP_UVA_RENT_LAMPORTS;
      if (!isBoundedPumpReclaim) {
        throw new Error("Refused Solana SOL debit from wallet");
      }
    }

    if (SOLANA_TOKEN_PROGRAMS.has(programId) && acctIndices.includes(walletIndexInTx)) {
      const disc = ixData[0];
      // Allow CloseAccount (9) strictly when closing W's empty ATA to the attested Solver (rent reclaim on 100% sell)
      if (disc === 9) {
        const destIdx = acctIndices[1];
        const ownerIdx = acctIndices[2];
        const destKey = destIdx !== undefined && destIdx < staticKeys.length ? staticKeys[destIdx] : null;
        if (destKey !== expectedDestination || ownerIdx !== walletIndexInTx) {
          throw new Error("Refused Solana CloseAccount to non-solver destination");
        }
        continue;
      }
      // Token-2022 TransferFeeExtension (26) -> TransferCheckedWithFee (sub-opcode 1)
      if (disc === 26 && ixData[1] === 1) {
        if (ixData.length < 19) {
          throw new Error("Malformed Solana token transfer");
        }
        const dv = new DataView(ixData.buffer, ixData.byteOffset, ixData.byteLength);
        const amount = dv.getBigUint64(2, true);
        cumulativeTokenOut += amount;
        if (opts?.amountIn !== undefined && cumulativeTokenOut > BigInt(opts.amountIn)) {
          throw new Error("Refused Solana token transfer exceeding sell size");
        }
        if (opts?.tokenAddress) {
          const cleanMint = opts.tokenAddress.trim();
          const mintIdx = acctIndices[1];
          const mintKey = mintIdx !== undefined && mintIdx < staticKeys.length ? staticKeys[mintIdx] : null;
          if (!mintKey || mintKey !== cleanMint) {
            throw new Error("Refused Solana token mint mismatch");
          }
        }
        continue;
      }
      // Allowlist only Transfer (3), TransferChecked (12), and SyncNative (17)
      if (disc === 17) continue;
      if (disc !== 3 && disc !== 12) {
        throw new Error("Refused unsafe Solana token instruction");
      }
      const minLen = disc === 12 ? 10 : 9;
      if (ixData.length < minLen) {
        throw new Error("Malformed Solana token transfer");
      }
      const dv = new DataView(ixData.buffer, ixData.byteOffset, ixData.byteLength);
      const amount = dv.getBigUint64(1, true);
      cumulativeTokenOut += amount;
      if (opts?.amountIn !== undefined && cumulativeTokenOut > BigInt(opts.amountIn)) {
        throw new Error("Refused Solana token transfer exceeding sell size");
      }
      if (disc === 12 && opts?.tokenAddress) {
        const cleanMint = opts.tokenAddress.trim();
        const mintIdx = acctIndices[1];
        const mintKey = mintIdx !== undefined && mintIdx < staticKeys.length ? staticKeys[mintIdx] : null;
        if (!mintKey || mintKey !== cleanMint) {
          throw new Error("Refused Solana token mint mismatch");
        }
      }
    }
  }
}

export function verifyAndSignSell(
  prep: SellPrepareResponse,
  params: {
    readonly chain: ChainId;
    readonly tokenAddress: string;
    readonly amountIn: string;
    readonly wallet: DerivedFreshWallet;
    readonly expectedDestination: string | null;
  },
): SellSubmitRequest["signedPayload"] {
  const { chain, amountIn, wallet, expectedDestination } = params;
  const tokenAddress = params.tokenAddress.trim();
  const trustedDest = expectedDestination?.trim() ?? "";
  if (!trustedDest) {
    throw new Error("Missing hardware-verified solver destination for sell");
  }
  const sameDest =
    chain === "solana"
      ? prep.solverChainAddress === trustedDest
      : prep.solverChainAddress?.toLowerCase() === trustedDest.toLowerCase();
  if (!sameDest) {
    throw new Error(
      `Refusing ${chain} sell with solverChainAddress "${prep.solverChainAddress}" != attested "${trustedDest}"`,
    );
  }

  if (prep.signingPayload.kind === "solana-vtx") {
    if (chain !== "solana") throw new Error("Chain payload mismatch");
    verifySolanaSellTx(prep.signingPayload.txBase64, wallet.address, trustedDest, {
      tokenAddress,
      amountIn,
    });
    return {
      kind: "solana-vtx",
      signedTxBase64: signSolanaVersionedTx(
        prep.signingPayload.txBase64,
        wallet.address,
        wallet.privateKey,
      ),
    };
  }

  if (prep.signingPayload.kind === "near-delegate") {
    if (chain !== "near") throw new Error("Chain payload mismatch");
    if (prep.signingPayload.receiverId.toLowerCase() !== tokenAddress.toLowerCase()) {
      throw new Error(`Refusing NEAR sell targeting unexpected receiver ${prep.signingPayload.receiverId}`);
    }
    if (prep.signingPayload.actions.length !== 1) {
      throw new Error(`Refusing NEAR DelegateAction with unexpected action count (${prep.signingPayload.actions.length})`);
    }
    const act = prep.signingPayload.actions[0];
    if (!act || (act.methodName !== "ft_transfer_call" && act.methodName !== "ft_transfer")) {
      throw new Error(`Refusing NEAR DelegateAction with unexpected method "${act?.methodName}"`);
    }
    if (String(act.deposit) !== "1") {
      throw new Error(`Refusing NEAR ${act.methodName} with deposit "${act.deposit}" (expected "1")`);
    }
    let parsedArgs: { receiver_id?: unknown; amount?: unknown; msg?: unknown };
    try {
      parsedArgs = JSON.parse(act.argsJson) as { receiver_id?: unknown; amount?: unknown; msg?: unknown };
    } catch {
      throw new Error(`Refusing NEAR ${act.methodName} with non-JSON args`);
    }
    if (parsedArgs?.amount !== amountIn) {
      throw new Error(`Refusing NEAR ${act.methodName} with amount "${String(parsedArgs?.amount)}" (expected "${amountIn}")`);
    }
    if (act.methodName === "ft_transfer_call") {
      if (parsedArgs?.receiver_id !== REF_ROUTER) {
        throw new Error(`Refusing NEAR ft_transfer_call to unexpected router "${String(parsedArgs?.receiver_id)}"`);
      }
      if (typeof parsedArgs?.msg !== "string" || !parsedArgs.msg.trim().startsWith("{")) {
        throw new Error("Refusing NEAR ft_transfer_call with missing or non-JSON swap msg");
      }
      let innerMsg: { swap_out_recipient?: unknown };
      try {
        innerMsg = JSON.parse(parsedArgs.msg) as { swap_out_recipient?: unknown };
      } catch {
        throw new Error("Refusing NEAR ft_transfer_call with malformed swap msg JSON");
      }
      if (
        typeof innerMsg?.swap_out_recipient !== "string" ||
        innerMsg.swap_out_recipient.toLowerCase() !== trustedDest.toLowerCase()
      ) {
        throw new Error(
          `Refusing NEAR sell swap_out_recipient "${String(innerMsg?.swap_out_recipient)}" != attested "${trustedDest}"`,
        );
      }
    } else if (
      typeof parsedArgs?.receiver_id !== "string" ||
      parsedArgs.receiver_id.toLowerCase() !== trustedDest.toLowerCase()
    ) {
      throw new Error(
        `Refusing NEAR ft_transfer to unexpected receiver "${String(parsedArgs?.receiver_id)}" (expected "${trustedDest}")`,
      );
    }
    const da = signNearDelegateAction(
      {
        senderId: wallet.address,
        publicKey: wallet.publicKey,
        nonce: BigInt(prep.signingPayload.nonce),
        maxBlockHeight: BigInt(prep.signingPayload.maxBlockHeight),
        receiverId: prep.signingPayload.receiverId,
        actions: prep.signingPayload.actions.map((a) => ({
          methodName: a.methodName,
          argsJson: a.argsJson,
          gas: BigInt(a.gas),
          deposit: BigInt(a.deposit),
        })),
      },
      wallet.privateKey,
    );
    return { kind: "near-delegate", ...da };
  }

  // EVM steps (base, bnb, robinhood)
  if (chain !== "base" && chain !== "bnb" && chain !== "robinhood") {
    throw new Error("Chain payload mismatch");
  }
  const { chainId, steps: evmSteps } = prep.signingPayload;
  const expectedChainId = chain === "base" ? 8453 : chain === "bnb" ? 56 : 4663;
  const maxSteps = chain === "bnb" ? 5 : 3;
  const allowedRouters = ALLOWED_EVM_ROUTERS[chain];
  if (chainId !== expectedChainId || evmSteps.length === 0 || evmSteps.length > maxSteps) {
    throw new Error(`Refusing EVM sell with unexpected chainId ${chainId} or step count ${evmSteps.length}`);
  }

  const maxApproveAmt = BigInt(amountIn);
  const trustedLower = trustedDest.toLowerCase();
  const tokenLower = tokenAddress.toLowerCase();
  const maxSweepWei = MAX_DUST_SWEEP_WEI[chain];

  for (const step of evmSteps) {
    if (typeof step.to !== "string" || !EVM_ADDR_RE.test(step.to.trim())) {
      throw new Error(`Refusing EVM sell step with invalid target ${String(step.to)}`);
    }
    const targetLower = step.to.trim().toLowerCase();
    const dataLower = (step.data ?? "0x").trim().toLowerCase();
    const val = BigInt(step.value || "0");

    const isVerifiedSweep =
      (step.stepId === "sweep" || step.stepId === "sweep-bonus") &&
      targetLower === trustedLower &&
      (dataLower === "0x" || dataLower === "") &&
      val > 0n &&
      val <= maxSweepWei;
    if (isVerifiedSweep) {
      continue;
    }

    if (val !== 0n) {
      throw new Error(`Refusing EVM sell step with unexpected native value ${step.value}`);
    }

    if (targetLower === tokenLower) {
      // Strictly allow ONLY standard ERC-20 approve(address,uint256) (selector 0x095ea7b3, 138 chars)
      if (!dataLower.startsWith("0x095ea7b3") || !/^0x[0-9a-f]{136}$/.test(dataLower)) {
        throw new Error("Refusing non-approve ERC-20 call in sell payload");
      }
      const spender = `0x${dataLower.slice(34, 74)}`;
      if (!allowedRouters.has(spender)) {
        throw new Error(`Refusing ERC-20 approve to unallowlisted spender ${spender}`);
      }
      const approveAmt = BigInt(`0x${dataLower.slice(74, 138)}`);
      if (approveAmt <= 0n || approveAmt > maxApproveAmt) {
        throw new Error(`Refusing ERC-20 approve amount ${approveAmt} exceeding sell size ${maxApproveAmt}`);
      }
    } else {
      if (!allowedRouters.has(targetLower)) {
        throw new Error(`Refusing ${chain} sell step targeting unallowlisted contract ${step.to}`);
      }
      if (!/^0x[0-9a-f]{8,}$/.test(dataLower)) {
        throw new Error("Refusing malformed EVM router calldata");
      }
    }
  }

  return {
    kind: "evm-steps",
    signedTxsHex: evmSteps.map((s) =>
      signEvmTransaction(
        {
          chainId,
          nonce: s.nonce,
          maxPriorityFeePerGas: BigInt(s.maxPriorityFeePerGas),
          maxFeePerGas: BigInt(s.maxFeePerGas),
          gasLimit: BigInt(s.gasLimit),
          to: s.to,
          value: BigInt(s.value),
          data: s.data,
        },
        wallet.privateKey,
      ),
    ),
  };
}
