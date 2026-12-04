// server.js — HTTP-транспорт и веб-интерфейс.
//
// Сам разговор здесь не живёт: один ход целиком делает core.js, а этот файл только
// раздаёт страницу, отдаёт события в браузер и складывает служебные ручки. Так же
// поступает telegram.js — оба транспорта дергают один и тот же core.reply.

require('./env').load();

const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const core = require('./core');
const people = require('./people');
const memory = require('./memory');
const upstream = require('./upstream');

const PORT = Number(process.env.PORT) || 8790;

const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function serveStatic(req, res) {
  let reqPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (reqPath === '/') reqPath = '/index.html';

  const filePath = path.normalize(path.join(PUBLIC_DIR, reqPath));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
    res.end(data);
  });
}

async function handleChat(req, res) {
  let body = {};
  try {
    body = JSON.parse((await readBody(req)) || '{}');
  } catch {
    sendJson(res, 400, { error: 'невалидный JSON' });
    return;
  }

  const text = String(body.text || '').trim();
  const id = String(body.person || 'local');
  if (!text) {
    sendJson(res, 400, { error: 'пустое сообщение' });
    return;
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });

  // Соединение может оборваться в любой момент: перезагрузил страницу, закрыл
  // вкладку, ушёл вайфай. Тогда писать в него нельзя, а ответ ей всё равно нужно
  // дописать в историю — поэтому просто перестаём отправлять и глушим таймер.
  let alive = true;
  const push = (obj) => {
    if (!alive) return;
    try {
      res.write(`data: ${JSON.stringify(obj)}\n\n`);
    } catch {
      alive = false;
    }
  };
  // Ждать можем долго: DeepSeek бывает перегружен, а очередь — общая на всех.
  // Комментарии SSE держат соединение и браузером игнорируются.
  const keepAlive = setInterval(() => {
    if (!alive) return;
    try {
      res.write(': ping\n\n');
    } catch {
      alive = false;
    }
  }, 15000);

  const drop = () => {
    alive = false;
    clearInterval(keepAlive);
  };
  res.on('close', drop);
  res.on('error', drop);
  req.on('error', drop);

  try {
    const { segments, meta } = await core.reply({ id, text, onEvent: push });
    push({ done: true, segments, ...meta });
  } catch (err) {
    // Наружу не отдаём ни кода, ни текста апстрима.
    console.log(`[${id}] ответ не получен: ${err.message}`);
    push({ error: upstream.RETRYABLE.test(err.message) ? 'молчит' : 'что-то сломалось' });
  } finally {
    clearInterval(keepAlive);
  }
  if (alive) res.end();
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const who = () => String(url.searchParams.get('person') || 'local');

  try {
    if (url.pathname === '/api/chat' && req.method === 'POST') {
      await handleChat(req, res);
      return;
    }

    if (url.pathname === '/api/health' && req.method === 'GET') {
      const g = people.loadGlobal();
      const p = people.load(who());
      upstream.probe((connected) =>
        sendJson(res, 200, {
          connected,
          upstream: upstream.UPSTREAM,
          память: memory.stats(),
          очередь: core.queueLength(),
          ...g,
          trust: p.trust,
          patience: p.patience,
          person: p.id,
        })
      );
      return;
    }

    if (url.pathname === '/api/people' && req.method === 'GET') {
      sendJson(res, 200, { people: people.list() });
      return;
    }

    if (url.pathname === '/api/history' && req.method === 'GET') {
      sendJson(res, 200, { history: people.load(who()).history });
      return;
    }

    if (url.pathname === '/api/incoming' && req.method === 'GET') {
      const out = await core.maybePing({ id: who() });
      sendJson(res, 200, out || { none: true });
      return;
    }

    // Ползунки: настроение и модель общие, отношение и терпение — этого человека.
    if (url.pathname === '/api/state' && req.method === 'POST') {
      const patch = JSON.parse((await readBody(req)) || '{}');
      const g = people.loadGlobal();
      if (patch.mood !== undefined) g.mood = people.clamp(people.num(patch.mood, g.mood), -100, 100);
      if (patch.model) g.model = String(patch.model);
      if (patch.proactive !== undefined) g.proactive = Boolean(patch.proactive);
      people.saveGlobal(g);

      const p = people.load(String(patch.person || 'local'));
      if (patch.trust !== undefined) p.trust = people.clamp(people.num(patch.trust, p.trust), -100, 100);
      if (patch.patience !== undefined) {
        p.patience = people.clamp(people.num(patch.patience, p.patience), 0, 100);
      }
      people.save(p);
      sendJson(res, 200, { ...g, trust: p.trust, patience: p.patience, person: p.id });
      return;
    }

    // Пополнение эталонных примеров прямо из переписки: одна кнопка на её
    // сообщении. Это самый дешёвый способ набрать goldset — вкус нужен живой.
    if (url.pathname === '/api/goldset' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const pair = {
        user: String(body.user || '').trim().slice(0, 400),
        rem: String(body.rem || '').trim().slice(0, 400),
      };
      if (!pair.user || !pair.rem) {
        sendJson(res, 400, { error: 'нужны обе реплики' });
        return;
      }
      fs.appendFileSync(
        path.join(__dirname, 'knowledge', 'dialogues', 'goldset.jsonl'),
        `${JSON.stringify(pair)}\n`,
        'utf8'
      );
      sendJson(res, 200, { ok: true });
      return;
    }

    // Знакомство заново — только с этим человеком, остальные не трогаются.
    if (url.pathname === '/api/reset' && req.method === 'POST') {
      const p = people.load(who());
      const fresh = { ...p, history: [], trust: 10, patience: 100, lastSeen: 0 };
      fresh.sessionId = `rem-${people.safeId(p.id)}-${Date.now().toString(36)}`;
      fresh.nextPingAfter = 0;
      fresh.pingsSinceHim = 0;
      fresh.sessionTurns = 0;
      fresh.needBrief = false;
      fresh.sticky = {};
      people.save(fresh);
      sendJson(res, 200, { ok: true, person: fresh.id });
      return;
    }

    if (req.method === 'GET') {
      serveStatic(req, res);
      return;
    }

    res.writeHead(404);
    res.end('Not found');
  } catch (err) {
    if (!res.headersSent) sendJson(res, 500, { error: err.message });
    else res.end();
  }
});

// Ответ может ждать десятки минут, если DeepSeek перегружен или очередь длинная:
// снимаем таймауты, иначе Node оборвёт запрос через пять минут по умолчанию.
server.requestTimeout = 0;
server.timeout = 0;

// Пульс. Если сервер однажды снова замолчит, по логу будет видно, в какую минуту
// это случилось: живой процесс пишет строку раз в минуту, зависший перестаёт.
// Идёт в stderr, чтобы не мешаться в основном выводе.
if (process.env.REM_HEARTBEAT !== '0') {
  const beat = setInterval(() => {
    const mb = Math.round(process.memoryUsage().rss / 1048576);
    process.stderr.write(`. пульс ${new Date().toLocaleTimeString('ru-RU')} rss ${mb}MB\n`);
  }, 60000);
  beat.unref();
}

// Необработанный сбой в фоновой задаче по умолчанию валит процесс целиком. Для
// чата это плохой обмен: лучше потерять один ход, чем всю переписку.
process.on('unhandledRejection', (err) => {
  console.log(`Необработанный сбой в фоне: ${err?.message || err}`);
});
process.on('uncaughtException', (err) => {
  console.log(`Необработанное исключение: ${err?.message || err}`);
});

// Второй запуск на том же порту раньше молча падал, а окно оставалось открытым —
// со стороны это выглядело как «сервер работает, но ничего не отвечает».
server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.log(`\nПорт ${PORT} уже занят: чат где-то запущен.`);
    console.log('Закрой то окно (или сними процесс) и запусти заново — двух сразу быть не должно.\n');
  } else {
    console.log(`Сервер не поднялся: ${err.message}`);
  }
  process.exit(1);
});

// На обычной машине слушаем петлю. На хостинге (Railway и т.п.) адрес задаётся
// переменной окружения — там нужен 0.0.0.0, иначе входящий трафик не дойдёт.
const HOST = process.env.HOST || '127.0.0.1';
server.listen(PORT, HOST, () => {
  people.migrateLegacy();
  const g = people.loadGlobal();
  console.log(`\nРэм слушает:      http://${HOST}:${PORT}`);
  console.log(`Апстрим:          ${upstream.UPSTREAM}  (River.ai)`);
  console.log(`Модель:           ${g.model}`);
  console.log(`Память:           ${memory.backend}`);
  console.log(`Собеседников:     ${people.list().length}\n`);
  upstream.probe((ok) => {
    if (!ok) {
      console.log(`! River.ai на ${upstream.UPSTREAM} не отвечает или RIVER_API_KEY неверен.`);
    }
  });

  // Телеграм поднимается сам, если есть сессия и ключи. Нет — работает только веб,
  // и это не ошибка: до логина проект должен запускаться как раньше.
  if (process.env.REM_TELEGRAM !== '0') {
    require('./telegram')
      .start()
      .catch((err) => console.log(`Telegram не поднялся: ${err.message}`));
  }
});

