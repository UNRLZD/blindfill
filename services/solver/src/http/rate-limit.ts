import type { IncomingMessage } from "node:http";

const BETA_CHALLENGE_RATE_LIMIT_MAX = 20;
const BETA_CHALLENGE_GLOBAL_MAX = 240;
const BETA_CHALLENGE_RATE_WINDOW_MS = 10 * 60_000;
const BETA_VERIFY_RATE_LIMIT_MAX = 30;
const BETA_VERIFY_RATE_WINDOW_MS = 10 * 60_000;
const CHECK_CODE_MISS_LIMIT = 5;
const CHECK_CODE_GLOBAL_MISS_LIMIT_DEFAULT = 60;
const CHECK_CODE_MISS_WINDOW_MS = 30_000;
const RPC_READ_RATE_LIMIT_MAX = 120;
const RPC_READ_RATE_WINDOW_MS = 60_000;
const RPC_BROADCAST_RATE_LIMIT_MAX = 20;
const RPC_BROADCAST_RATE_WINDOW_MS = 60_000;

export class KeyedSlidingWindow {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly maxHits: number,
    private readonly windowMs: number,
    private readonly maxKeys = 2_000,
  ) {}

  allow(key: string, nowMs = Date.now()): boolean {
    const recent = (this.hits.get(key) ?? []).filter((t) => nowMs - t < this.windowMs);
    if (recent.length >= this.maxHits) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(nowMs);
    this.hits.set(key, recent);
    if (this.hits.size > this.maxKeys) {
      for (const [k, v] of this.hits.entries()) {
        if (!v.some((t) => nowMs - t < this.windowMs)) this.hits.delete(k);
      }
    }
    return true;
  }
}

export interface SolverRateLimiters {
  checkBetaChallenge(req: IncomingMessage, nowMs?: number): boolean;
  checkBetaVerify(req: IncomingMessage, nowMs?: number): boolean;
  getCheckCodeRetrySec(req: IncomingMessage, nowMs?: number): number;
  recordCheckCodeMiss(req: IncomingMessage, nowMs?: number): void;
  checkRpcRead(req: IncomingMessage, nowMs?: number): boolean;
  checkRpcBroadcast(sessionKey: string, nowMs?: number): boolean;
}

export function createRateLimiters(
  clientIpOf: (req: IncomingMessage) => string,
  checkCodeGlobalMissLimit = CHECK_CODE_GLOBAL_MISS_LIMIT_DEFAULT,
): SolverRateLimiters {
  const betaChallengeByIp = new KeyedSlidingWindow(BETA_CHALLENGE_RATE_LIMIT_MAX, BETA_CHALLENGE_RATE_WINDOW_MS);
  let betaChallengeGlobal: number[] = [];
  const betaVerifyByIp = new KeyedSlidingWindow(BETA_VERIFY_RATE_LIMIT_MAX, BETA_VERIFY_RATE_WINDOW_MS);
  const checkCodeMissesByIp = new Map<string, number[]>();
  let checkCodeGlobalMisses: number[] = [];
  const rpcReadByIp = new KeyedSlidingWindow(RPC_READ_RATE_LIMIT_MAX, RPC_READ_RATE_WINDOW_MS);
  const rpcBroadcastBySession = new KeyedSlidingWindow(RPC_BROADCAST_RATE_LIMIT_MAX, RPC_BROADCAST_RATE_WINDOW_MS);

  return {
    checkBetaChallenge(req, nowMs = Date.now()): boolean {
      betaChallengeGlobal = betaChallengeGlobal.filter((t) => nowMs - t < BETA_CHALLENGE_RATE_WINDOW_MS);
      if (betaChallengeGlobal.length >= BETA_CHALLENGE_GLOBAL_MAX) return false;
      if (!betaChallengeByIp.allow(clientIpOf(req), nowMs)) return false;
      betaChallengeGlobal.push(nowMs);
      return true;
    },

    checkBetaVerify(req, nowMs = Date.now()): boolean {
      return betaVerifyByIp.allow(clientIpOf(req), nowMs);
    },

    getCheckCodeRetrySec(req, nowMs = Date.now()): number {
      checkCodeGlobalMisses = checkCodeGlobalMisses.filter((t) => nowMs - t < CHECK_CODE_MISS_WINDOW_MS);
      if (checkCodeGlobalMisses.length >= checkCodeGlobalMissLimit) {
        const oldestGlobal = checkCodeGlobalMisses[0]!;
        return Math.max(1, Math.ceil((oldestGlobal + CHECK_CODE_MISS_WINDOW_MS - nowMs) / 1_000));
      }
      const ip = clientIpOf(req);
      const recent = (checkCodeMissesByIp.get(ip) ?? []).filter((t) => nowMs - t < CHECK_CODE_MISS_WINDOW_MS);
      checkCodeMissesByIp.set(ip, recent);
      if (recent.length < CHECK_CODE_MISS_LIMIT) return 0;
      const oldest = recent[0]!;
      return Math.max(1, Math.ceil((oldest + CHECK_CODE_MISS_WINDOW_MS - nowMs) / 1_000));
    },

    recordCheckCodeMiss(req, nowMs = Date.now()): void {
      checkCodeGlobalMisses = checkCodeGlobalMisses.filter((t) => nowMs - t < CHECK_CODE_MISS_WINDOW_MS);
      checkCodeGlobalMisses.push(nowMs);
      const ip = clientIpOf(req);
      const recent = (checkCodeMissesByIp.get(ip) ?? []).filter((t) => nowMs - t < CHECK_CODE_MISS_WINDOW_MS);
      recent.push(nowMs);
      checkCodeMissesByIp.set(ip, recent);
      if (checkCodeMissesByIp.size > 2_000) {
        for (const [k, v] of checkCodeMissesByIp.entries()) {
          if (!v.some((t) => nowMs - t < CHECK_CODE_MISS_WINDOW_MS)) checkCodeMissesByIp.delete(k);
        }
      }
    },

    checkRpcRead(req, nowMs = Date.now()): boolean {
      return rpcReadByIp.allow(clientIpOf(req), nowMs);
    },

    checkRpcBroadcast(sessionKey, nowMs = Date.now()): boolean {
      return rpcBroadcastBySession.allow(sessionKey, nowMs);
    },
  };
}
