FROM node:24-alpine AS builder
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@10.33.1 --activate

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/sdk/package.json packages/sdk/tsconfig.json ./packages/sdk/
COPY packages/sdk/bin ./packages/sdk/bin
COPY services/solver/package.json services/solver/tsconfig.json ./services/solver/
RUN pnpm install --frozen-lockfile --filter @unrlzd/blindfill --filter @unrlzd/blindfill-solver

COPY packages/sdk/src ./packages/sdk/src
COPY services/solver/src ./services/solver/src
RUN pnpm --filter @unrlzd/blindfill build && pnpm --filter @unrlzd/blindfill-solver build

FROM node:24-alpine
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@10.33.1 --activate
COPY --from=builder /app/package.json /app/pnpm-workspace.yaml /app/pnpm-lock.yaml ./
COPY --from=builder /app/packages/sdk/package.json ./packages/sdk/
COPY --from=builder /app/packages/sdk/bin ./packages/sdk/bin
COPY --from=builder /app/packages/sdk/dist ./packages/sdk/dist
COPY --from=builder /app/services/solver/package.json ./services/solver/
COPY --from=builder /app/services/solver/dist ./services/solver/dist
RUN pnpm install --frozen-lockfile --prod --filter @unrlzd/blindfill --filter @unrlzd/blindfill-solver

ENV NODE_ENV=production
ENV PORT=8080
ENV HOST=0.0.0.0
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || '8080') + '/healthz').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]
CMD ["node", "services/solver/dist/main.js"]
