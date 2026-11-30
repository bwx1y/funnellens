FROM oven/bun:1-alpine AS base
WORKDIR /app

FROM base AS install
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

FROM base AS release
COPY --from=install --chown=bun:bun /app/node_modules ./node_modules
COPY --chown=bun:bun . .
RUN sed -i 's/\r$//' docker-entrypoint.sh && chmod +x docker-entrypoint.sh && mkdir -p /app/log && chown bun:bun /app /app/log

USER bun
EXPOSE 3000
ENTRYPOINT ["/app/docker-entrypoint.sh"]
