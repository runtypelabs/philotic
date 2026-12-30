FROM node:24-bookworm-slim AS toolchain
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./

FROM toolchain AS production
RUN --mount=type=cache,id=philotic-pnpm,target=/root/.local/share/pnpm/store pnpm install --prod --frozen-lockfile

FROM toolchain AS build
RUN --mount=type=cache,id=philotic-pnpm,target=/root/.local/share/pnpm/store pnpm install --frozen-lockfile
COPY tsconfig.json ./
COPY src/ ./src/
RUN pnpm build

FROM node:24-bookworm-slim AS server
WORKDIR /app
ENV NODE_ENV=production
COPY --from=production /app/node_modules/ ./node_modules/
COPY --from=build /app/dist/ ./dist/
COPY package.json ./
COPY migrations/ ./migrations/
COPY skills/ ./skills/
RUN install -d -m 0700 -o node -g node /data
USER node
EXPOSE 8789
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8789/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
ENTRYPOINT ["node", "dist/cli.js"]
CMD ["serve", "--host", "0.0.0.0", "--port", "8789", "--db", "/data/philotic.sqlite"]
