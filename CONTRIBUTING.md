# Contributing to BlindFill

Keep pull requests focused, tested, and free of unrelated formatting churn.

## Local Setup

This repository requires Node `>= 22.12` and pnpm `>= 10.26`. Install dependencies and run the full check suite from the root directory:

```bash
pnpm install
pnpm check
```

The `pnpm check` script runs four steps in sequence. First, `pnpm build` compiles `@unrlzd/blindfill` with `tsdown`, `@unrlzd/blindfill-solver` with `tsc`, and `@unrlzd/blindfill-poc` with `vite build`. Next, `pnpm typecheck` verifies TypeScript types across the workspace. Then `pnpm test` runs the Vitest suites in `packages/sdk`, `services/solver`, and `apps/poc`. Finally, `pnpm size-check` verifies that the `@unrlzd/blindfill` ESM output stays below the `100 KB` gzipped limit.

While iterating on a single package, you can run its tests directly:

```bash
pnpm --filter @unrlzd/blindfill test
pnpm --filter @unrlzd/blindfill-solver test
pnpm --filter @unrlzd/blindfill-poc test
```

## Pull Request Expectations

Add a failing regression test before fixing a bug, especially in key derivation, signature checks, `FloatLedger`, `AutoRebalancer`, or chain executors.

Never commit `.env` files, private keys, API tokens, or real invite codes. CI runs pinned `gitleaks` (`v8.30.1`) on every push and pull request. You can run `gitleaks detect --source . --redact` locally before opening a PR.

Keep `@unrlzd/blindfill` small. The SDK currently builds to `7.7 KB` gzipped with only `@noble/curves` and `@noble/hashes` as runtime dependencies, so heavy chain SDKs do not belong in `packages/sdk`.

All new dependencies must be compatible with our dual license. Zero GPL-3.0 dependencies are allowed.

## Licensing

Contributions are dual-licensed under [MIT](LICENSE-MIT) or [Apache-2.0](LICENSE-APACHE), at the user's option. By submitting a pull request, you agree to license your contribution under both terms.
