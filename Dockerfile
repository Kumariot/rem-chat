# Dockerfile — образ для Railway / Render / любого Docker-хоста.
#
# Node 22 нужен из-за встроенного node:sqlite. В образе нет компиляторов, только
# рантайм: зависимостей с нативной сборкой у нас нет (telegram и qrcode-terminal
# ставятся как обычные js-пакеты).
FROM node:22-slim

ENV NODE_ENV=production
WORKDIR /app

# Сначала манифесты — слой зависимостей кэшируется между сборками.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# Остальной код и знания.
COPY . .

# Данные (сессия Telegram, история, memory.db) — на постоянный диск. Railway
# монтирует его в /data, путь задаётся переменной DATA_DIR.
ENV DATA_DIR=/data
RUN mkdir -p /data

EXPOSE 8790

CMD ["node", "server.js"]
