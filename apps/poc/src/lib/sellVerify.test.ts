import { describe, expect, it } from "vitest";
import { b58Decode, deriveFreshWallet, toBase64, type SellPrepareResponse } from "@unrlzd/blindfill";
import { verifyAndSignSell, verifySolanaSellTx } from "./sellVerify.js";

const ROOT = new Uint8Array(32).fill(7);
const SOL_W = deriveFreshWallet(ROOT, "solana", 0);
const SOL_SOLVER = deriveFreshWallet(new Uint8Array(32).fill(9), "solana", 0).address;
const SOL_ATTACKER = deriveFreshWallet(new Uint8Array(32).fill(11), "solana", 0).address;
const EVM_W = deriveFreshWallet(ROOT, "bnb", 0);
const EVM_SOLVER = "0x02151d84EF543e4EcEF117a1a17A7Eaa9b424f52";
const NEAR_W = deriveFreshWallet(ROOT, "near", 0);
const NEAR_SOLVER = "87ea8fb0343f98d7ef9bd08bcd4e241c8b15821b46a91788b24c5f3ea12a6b6c";

const SYSTEM_PROG = "11111111111111111111111111111111";
const TOKEN_PROG = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";

function buildSolanaV0Tx(opts: {
  readonly signers: string[];
  readonly extraKeys?: string[];
  readonly instructions: Array<{ programIndex: number; accounts: number[]; data: number[] }>;
}): string {
  const keys = [...opts.signers, ...(opts.extraKeys ?? [])];
  const bytes: number[] = [];
  // Signature vector: count + 64 zero bytes each
  bytes.push(opts.signers.length);
  for (let i = 0; i < opts.signers.length * 64; i++) bytes.push(0);
  // V0 prefix + header (numRequiredSigs, numReadonlySigned, numReadonlyUnsigned)
  bytes.push(0x80, opts.signers.length, 0, 0);
  // Static keys
  bytes.push(keys.length);
  for (const k of keys) {
    bytes.push(...b58Decode(k));
  }
  // Recent blockhash (32 bytes)
  for (let i = 0; i < 32; i++) bytes.push(1);
  // Instructions
  bytes.push(opts.instructions.length);
  for (const ix of opts.instructions) {
    bytes.push(ix.programIndex, ix.accounts.length, ...ix.accounts, ix.data.length, ...ix.data);
  }
  // 0 ALT lookups
  bytes.push(0);
  return toBase64(new Uint8Array(bytes));
}

function encodeApprove(spender: string, amount: bigint): string {
  const sp = spender.replace(/^0x/i, "").toLowerCase().padStart(64, "0");
  const amt = amount.toString(16).padStart(64, "0");
  return `0x095ea7b3${sp}${amt}`;
}

describe("apps/poc strict pre-sign sell verification", () => {
  it("refuses Solana sell with attacker fee payer, SOL drain, or SPL Approve/SetAuthority", () => {
    const wrongPayer = buildSolanaV0Tx({
      signers: [SOL_ATTACKER, SOL_W.address],
      extraKeys: [TOKEN_PROG],
      instructions: [],
    });
    expect(() => verifySolanaSellTx(wrongPayer, SOL_W.address, SOL_SOLVER)).toThrow(/fee payer/i);

    // SystemProgram Transfer (disc 2) debiting SOL from W
    const solDrain = buildSolanaV0Tx({
      signers: [SOL_SOLVER, SOL_W.address],
      extraKeys: [SYSTEM_PROG, SOL_ATTACKER],
      instructions: [
        {
          programIndex: 2,
          accounts: [1, 3],
          data: [2, 0, 0, 0, 0x40, 0x42, 0x0f, 0, 0, 0, 0, 0],
        },
      ],
    });
    expect(() => verifySolanaSellTx(solDrain, SOL_W.address, SOL_SOLVER)).toThrow(/SOL debit/i);

    // SPL Token Approve (disc 4) acting on W
    const splApprove = buildSolanaV0Tx({
      signers: [SOL_SOLVER, SOL_W.address],
      extraKeys: [TOKEN_PROG],
      instructions: [{ programIndex: 2, accounts: [1], data: [4, 1, 0, 0, 0, 0, 0, 0, 0] }],
    });
    expect(() => verifySolanaSellTx(splApprove, SOL_W.address, SOL_SOLVER)).toThrow(/unsafe Solana token/i);

    // SPL CloseAccount (disc 9) sending rent to attacker instead of solver
    const badClose = buildSolanaV0Tx({
      signers: [SOL_SOLVER, SOL_W.address],
      extraKeys: [TOKEN_PROG, SOL_ATTACKER],
      instructions: [{ programIndex: 2, accounts: [3, 3, 1], data: [9] }],
    });
    expect(() => verifySolanaSellTx(badClose, SOL_W.address, SOL_SOLVER)).toThrow(/CloseAccount/i);

    // Legit SPL Transfer (disc 3) <= amountIn + CloseAccount to solver passes
    const valid = buildSolanaV0Tx({
      signers: [SOL_SOLVER, SOL_W.address],
      extraKeys: [TOKEN_PROG],
      instructions: [
        { programIndex: 2, accounts: [1], data: [3, 100, 0, 0, 0, 0, 0, 0, 0] },
        { programIndex: 2, accounts: [2, 0, 1], data: [9] },
      ],
    });
    expect(() => verifySolanaSellTx(valid, SOL_W.address, SOL_SOLVER, { amountIn: "100" })).not.toThrow();
    expect(() => verifySolanaSellTx(valid, SOL_W.address, SOL_SOLVER, { amountIn: "99" })).toThrow(/exceeding sell size/i);
  });

  it("refuses Base unallowlisted router, ERC-20 transfer instead of approve, and excessive approve amount", () => {
    const tokenAddr = "0x940181a94a35a4569e4529a3cdfb74e38fd98631";
    const baseRouter = "0x5567954cd026cebfe486062cb75848e0f1c12e58";
    const evilContract = "0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef";
    const baseStep = (to: string, data: string, value = "0") => ({
      stepId: "swap",
      to,
      value,
      data,
      nonce: 0,
      gasLimit: "150000",
      maxFeePerGas: "1000000000",
      maxPriorityFeePerGas: "1000000",
    });

    const mkPrep = (steps: ReturnType<typeof baseStep>[]): SellPrepareResponse => ({
      quoteId: "sq_1",
      chain: "base",
      expectedOut: "1000",
      minAmountOut: "950",
      expectedOutUsd: 1,
      solverChainAddress: EVM_SOLVER,
      expiresAtMs: Date.now() + 20_000,
      signingPayload: { kind: "evm-steps", chainId: 8453, steps },
    });

    // Unallowlisted router on Base
    expect(() =>
      verifyAndSignSell(mkPrep([baseStep(evilContract, "0x12345678")]), {
        chain: "base",
        tokenAddress: tokenAddr,
        amountIn: "500",
        wallet: EVM_W,
        expectedDestination: EVM_SOLVER,
      }),
    ).toThrow(/unallowlisted contract/i);

    // ERC-20 transfer() instead of approve()
    expect(() =>
      verifyAndSignSell(mkPrep([baseStep(tokenAddr, `0xa9059cbb${"00".repeat(64)}`)]), {
        chain: "base",
        tokenAddress: tokenAddr,
        amountIn: "500",
        wallet: EVM_W,
        expectedDestination: EVM_SOLVER,
      }),
    ).toThrow(/non-approve ERC-20/i);

    // Approve exceeding sell amount
    expect(() =>
      verifyAndSignSell(mkPrep([baseStep(tokenAddr, encodeApprove(baseRouter, 501n))]), {
        chain: "base",
        tokenAddress: tokenAddr,
        amountIn: "500",
        wallet: EVM_W,
        expectedDestination: EVM_SOLVER,
      }),
    ).toThrow(/exceeding sell size/i);

    // Valid approve + swap succeeds
    const signed = verifyAndSignSell(
      mkPrep([baseStep(tokenAddr, encodeApprove(baseRouter, 500n)), baseStep(baseRouter, "0xabcdef01")]),
      {
        chain: "base",
        tokenAddress: tokenAddr,
        amountIn: "500",
        wallet: EVM_W,
        expectedDestination: EVM_SOLVER,
      },
    );
    expect(signed.kind).toBe("evm-steps");
  });

  it("fails closed if hardware-attested destination is missing or mismatches NEAR prep", () => {
    const prep: SellPrepareResponse = {
      quoteId: "sq_near",
      chain: "near",
      expectedOut: "1000",
      minAmountOut: "950",
      expectedOutUsd: 1,
      solverChainAddress: NEAR_SOLVER,
      expiresAtMs: Date.now() + 20_000,
      signingPayload: {
        kind: "near-delegate",
        receiverId: "token.rhealab.near",
        nonce: "1",
        maxBlockHeight: "100000",
        actions: [
          {
            methodName: "ft_transfer",
            argsJson: JSON.stringify({ receiver_id: NEAR_SOLVER, amount: "100" }),
            gas: "30000000000000",
            deposit: "1",
          },
        ],
      },
    };
    expect(() =>
      verifyAndSignSell(prep, {
        chain: "near",
        tokenAddress: "token.rhealab.near",
        amountIn: "100",
        wallet: NEAR_W,
        expectedDestination: null,
      }),
    ).toThrow(/hardware-verified/i);

    expect(() =>
      verifyAndSignSell(prep, {
        chain: "near",
        tokenAddress: "token.rhealab.near",
        amountIn: "100",
        wallet: NEAR_W,
        expectedDestination: "ff".repeat(32),
      }),
    ).toThrow(/!= attested/i);

    const signed = verifyAndSignSell(prep, {
      chain: "near",
      tokenAddress: "token.rhealab.near",
      amountIn: "100",
      wallet: NEAR_W,
      expectedDestination: NEAR_SOLVER,
    });
    expect(signed.kind).toBe("near-delegate");
  });
});
