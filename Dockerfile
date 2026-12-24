# syntax=docker/dockerfile:1

FROM node:22-bookworm-slim AS builder
WORKDIR /app

COPY package.json ./
RUN npm install --no-audit --no-fund

COPY . .
RUN npm run build

FROM node:22-bookworm-slim AS runtime
WORKDIR /app

RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 python3-venv ca-certificates \
  && rm -rf /var/lib/apt/lists/*

RUN python3 -m venv /opt/prism-venv

ENV PATH="/opt/prism-venv/bin:$PATH"

COPY backend/requirements.txt ./backend/requirements.txt

RUN pip install --no-cache-dir -r backend/requirements.txt

RUN groupadd --system prism \
  && useradd --system --gid prism --create-home prism \
  && mkdir -p /app/data /mnt/prism-data \
  && chown -R prism:prism /app /mnt/prism-data

COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund \
  && npm cache clean --force

COPY --from=builder /app/dist ./dist
COPY server.ts ./
COPY server ./server
COPY backend ./backend
COPY src/types.ts ./src/types.ts
COPY src/utils ./src/utils

RUN rm -f server/*.test.ts src/utils/*.test.ts backend/test_*.py \
  && chown -R prism:prism /app

ENV NODE_ENV=production
ENV PORT=8080

EXPOSE 8080
USER prism

CMD ["./node_modules/.bin/tsx", "server.ts"]
