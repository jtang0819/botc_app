# Stage 1: Build the React client
FROM node:22.23.5-alpine AS client-builder

WORKDIR /app/client

COPY client/package*.json ./
RUN npm ci

COPY client/src ./src
COPY client/index.html ./
COPY client/vite.config.js ./
COPY client/eslint.config.js ./
COPY client/public ./public

RUN npm run build

# Stage 2: Final image with server and built client
FROM node:22.23.5-alpine

ENV NODE_ENV=production
WORKDIR /app

COPY --chown=node:node server/package*.json ./
RUN npm ci --omit=dev && npm cache clean --force && chown -R node:node /app

COPY --chown=node:node server/*.js ./
COPY --from=client-builder --chown=node:node /app/client/dist ./public

USER node

EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -q --spider http://127.0.0.1:3001/ || exit 1

CMD ["node", "server.js"]
