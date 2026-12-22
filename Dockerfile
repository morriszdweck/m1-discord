# Build stage
FROM oven/bun:1 AS build
WORKDIR /app
COPY package.json bun.lock* ./
RUN bun install --production
COPY . .

# Runtime stage
FROM oven/bun:1-slim
WORKDIR /app
ENV NODE_ENV=production
# M1's headless Chromium browser (playwright-core drives this system binary).
RUN apt-get update \
  && apt-get install -y --no-install-recommends chromium fonts-liberation ca-certificates \
  && rm -rf /var/lib/apt/lists/*
ENV BROWSER_EXECUTABLE=/usr/bin/chromium
COPY --from=build /app /app
RUN mkdir -p /app/data && chown -R bun:bun /app
USER bun
VOLUME ["/app/data"]
EXPOSE 8790
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD bun -e "fetch('http://127.0.0.1:'+(process.env.HEALTH_PORT||8790)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["bun", "run", "src/index.ts"]
