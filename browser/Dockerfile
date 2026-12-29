# Bauen aus der Repo-Wurzel, damit service/epg.js und die Logos nicht doppelt liegen:
#   docker build -f browser/Dockerfile -t kabelbox-tv .
FROM node:24-alpine

RUN apk add --no-cache ffmpeg

WORKDIR /app/browser
COPY browser/package.json browser/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

COPY browser/server.js ./
COPY browser/public ./public
COPY service/epg.js /app/service/epg.js
COPY webos-app/logos /app/webos-app/logos
COPY webos-app/js/logos.js /app/webos-app/js/logos.js
COPY branding /app/branding

ENV NODE_ENV=production PORT=8080 DATA_DIR=/data HLS_DIR=/tmp/kabelbox-hls
VOLUME /data

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT}/status" || exit 1

CMD ["node", "server.js"]
