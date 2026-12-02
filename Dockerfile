# Pinned to exact Playwright version matching package.json ("playwright": "1.65.2").
FROM mcr.microsoft.com/playwright:v1.65.2-noble AS builder

WORKDIR /app
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1

COPY package.json package-lock.json* ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
RUN npm run build

FROM mcr.microsoft.com/playwright:v1.65.2-noble

WORKDIR /app
ENV NODE_ENV=production
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1

COPY package.json package-lock.json* ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=builder --chown=pwuser:pwuser /app/dist ./dist
COPY --chown=pwuser:pwuser migrations ./migrations
RUN mkdir -p /data/shots && chown -R pwuser:pwuser /app /data/shots

USER pwuser
EXPOSE 3000

CMD ["node", "dist/src/server.js"]
