# syntax=docker/dockerfile:1

FROM node:22-slim AS web-build
WORKDIR /app/web
COPY web/package*.json ./
RUN npm ci
COPY web/ ./
ARG VITE_CLOUD_ENABLED=true
ENV VITE_CLOUD_ENABLED=${VITE_CLOUD_ENABLED}
RUN npm run build

FROM node:22-slim AS server-build
WORKDIR /app/server
COPY server/package*.json ./
RUN npm ci
COPY server/ ./
RUN npm run build

FROM node:22-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000
ENV DATA_DIR=/data
ENV TMP_DIR=/data/tmp

COPY --from=server-build /app/server/package*.json ./server/
COPY --from=server-build /app/server/node_modules ./server/node_modules
COPY --from=server-build /app/server/dist ./server/dist
COPY --from=web-build /app/web/dist ./web/dist

RUN mkdir -p /data/tmp && chown -R node:node /data /app
USER node

EXPOSE 3000
WORKDIR /app/server
CMD ["npm", "start"]
