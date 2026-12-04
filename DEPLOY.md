# Деплой на Railway (и вообще на Docker-хост)

Проект — обычное Node.js-приложение (Node >= 22, встроенный `node:sqlite`). Отдельный
сервер/вебхуки не нужны: он сам держит исходящее соединение с Telegram (MTProto) и
ходит к River.ai по HTTPS.

## 1. Подготовка: вход в Telegram (делается ЛОКАЛЬНО)

Сессия Telegram лежит в `data/telegram.session` и не хранится в git. Один раз войди
локально:

```bash
node tg-login.js      # вход по коду
# или
node tg-qr.js         # вход по QR
```

Появится `data/telegram.session`. Его нужно перенести на хостинг в том каталоге, куда
указывает `DATA_DIR` (см. шаг 3). Второй вариант — выполнить вход уже на хосте (тогда
сессия сразу окажется на volume), но это требует интерактивного терминала.

## 2. Переменные окружения (Railway → Variables)

Задай в панели Railway (НЕ через `.env`, он не заливается):

| Переменная        | Значение                                        |
| ----------------- | ----------------------------------------------- |
| `RIVER_BASE_URL`  | `https://api.river.ai/v1`                       |
| `RIVER_API_KEY`   | твой ключ `rv_...`                              |
| `REM_MODEL`       | `deepseek-ai/DeepSeek-V4.1-Flash-1017`          |
| `TG_API_ID`       | числовой id приложения Telegram                 |
| `TG_API_HASH`     | hash приложения                                 |
| `REM_TELEGRAM`    | `1` (запускать Telegram)                        |
| `HOST`            | `0.0.0.0` (обязательно для хостинга)            |
| `DATA_DIR`        | `/data` (путь к volume)                         |

`PORT` платформа подставляет сама.

## 3. Volume для данных

Без постоянного диска при каждом редеплое теряются сессия Telegram и память.

1. Railway → сервис → **Variables/Volumes** → добавь volume, mount path `/data`.
2. Убедись, что `DATA_DIR=/data`.
3. Залей туда `telegram.session` (можно через `railway run`/`ssh` или одной командой
   из локальной консоли, см. ниже).

Перенос сессии локально → на хост (пример через Railway CLI):

```bash
railway link
railway ssh "mkdir -p /data && cat > /data/telegram.session" < data/telegram.session
```

## 4. Деплой

Из GitHub:

1. Railway → New Project → Deploy from GitHub repo.
2. Railway увидит `Dockerfile` и `railway.json` и соберёт образ.
3. Добавь переменные и volume из шагов 2–3.
4. Deploy.

Локальная проверка образа (если установлен Docker):

```bash
docker build -t rem-chat .
docker run --rm -p 8790:8790 \
  -e RIVER_API_KEY=... -e TG_API_ID=... -e TG_API_HASH=... \
  -e HOST=0.0.0.0 -e REM_TELEGRAM=0 \
  -v "$PWD/data:/data" -e DATA_DIR=/data rem-chat
```

## Free-план Railway

- $5 ресурсов в месяц, без карты, 1 проект, 500 МБ RAM, volume 0.5 ГБ.
- Бесплатные сервисы «засыпают» без исходящего трафика — но Telegram-клиент держит
  постоянное соединение и не даёт уснуть.
- $5 хватает примерно на 500 МБ RAM круглосуточно. Проект укладывается в ~100–200 МБ.
- `data/` сейчас ~4 МБ, история и память растут медленно — 0.5 ГБ хватит надолго.

## Прочее

- Одновременно должен работать ОДИН экземпляр процесса — две копии с одной сессией
  Telegram конфликтуют.
- `.env`, `data/` и `node_modules/` в git не попадают (см. `.gitignore`).
- `knowledge/` — часть кода, заливается с репозиторием.
