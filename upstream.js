// upstream.js — разговор с моделью через OpenAI-совместимый API River.ai.
//
// Подключается из server.js, core.js и eval/run.js, чтобы у всех был один и тот же
// транспорт: один ключ, один адрес, одинаковый разбор потока.
//
// Раньше здесь был локальный прокси DeepSeek (FreeDeepseekAPI). Теперь — прямое
// обращение к https://api.river.ai/v1 с ответом в формате SSE.

const https = require('https');
const http = require('http');
const { URL } = require('url');

const BASE_URL = (process.env.RIVER_BASE_URL || 'https://api.river.ai/v1').replace(/\/+$/, '');
const API_KEY = process.env.RIVER_API_KEY || '';
const DEFAULT_MODEL = process.env.REM_MODEL || 'deepseek-ai/DeepSeek-V4.1-Flash-1017';

// Модель иногда присылает служебный блок безопасности прямо в тексте. Он не часть
// ответа, поэтому вырезаем его целиком и на лету, и из итоговой строки.
const SAFETY_BLOCK = /<ds_safety>[\s\S]*?<\/ds_safety>/gi;

function stripSafety(text) {
  return text.replace(SAFETY_BLOCK, '').replace(/<\/?ds_safety>/gi, '');
}

// Всё, что даёт слабый или временный сбой, — повторяем. Это либо перегрузка
// провайдера, либо обрыв связи, а не ошибка в запросе.
const RETRYABLE =
  /\b(400|408|409|425|429|500|502|503|504|520|521|522|523|524)\b|timeout|timed out|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|socket hang up|EPIPE|overloaded|rate limit/i;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function requestChunk({ messages, sessionId, model = DEFAULT_MODEL }) {
  return new Promise((resolve, reject) => {
    if (!API_KEY) {
      reject(new Error('RIVER_API_KEY не задан — допиши его в .env'));
      return;
    }

    const payload = JSON.stringify({ model, messages, stream: true });
    const target = new URL(`${BASE_URL}/chat/completions`);

    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(payload),
      Authorization: `Bearer ${API_KEY}`,
      Accept: 'text/event-stream',
    };
    if (sessionId) headers['x-agent-session'] = sessionId;

    const transport = target.protocol === 'http:' ? http : https;
    const req = transport.request(
      target,
      { method: 'POST', headers },
      (up) => {
        if (up.statusCode && up.statusCode >= 400) {
          let errBody = '';
          up.setEncoding('utf8');
          up.on('data', (c) => (errBody += c));
          up.on('end', () => reject(new Error(`upstream ${up.statusCode}: ${errBody.slice(0, 500)}`)));
          return;
        }

        let buf = '';
        let raw = '';
        up.setEncoding('utf8');
        up.on('data', (chunk) => {
          buf += chunk;
          let nl;
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line.startsWith('data:')) continue;
            const data = line.slice(5).trim();
            if (!data || data === '[DONE]') continue;
            try {
              const parsed = JSON.parse(data);
              const choice = parsed?.choices?.[0];
              const piece = choice?.delta?.content ?? choice?.message?.content ?? '';
              if (piece) raw += piece;
            } catch {
              // Неполный кусок JSON или служебная строка — пропускаем.
            }
          }
        });
        up.on('end', () => resolve({ raw, clean: stripSafety(raw) }));
        up.on('error', reject);
      }
    );

    req.on('error', (err) =>
      reject(new Error(`нет ответа от River.ai (${BASE_URL}): ${err.code || err.message}`))
    );
    req.setTimeout(180000, () => req.destroy(new Error('timeout')));
    req.write(payload);
    req.end();
  });
}

// Возвращает очищенный от служебных блоков текст ответа. onDelta получает
// очищенный целиком текст после завершения — для стриминга в браузере.
function chatStream({ messages, sessionId, model, onDelta = () => {} }) {
  return requestChunk({ messages, sessionId, model }).then(({ clean }) => {
    if (clean) onDelta(clean);
    return clean;
  });
}

// Долготерпеливый вариант: провайдер бывает занят, поэтому ждём и пробуем снова.
async function chatStreamPatient({
  attempts = 6,
  firstDelay = 5000,
  delayMs = 20000,
  onWait = () => {},
  ...opts
}) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await chatStream(opts);
    } catch (err) {
      if (attempt >= attempts || !RETRYABLE.test(err.message)) throw err;
      const wait = attempt === 1 ? firstDelay : delayMs;
      onWait({ attempt, wait, message: err.message });
      await sleep(wait);
    }
  }
}

// Проверка доступности API — дергаем /models, не тратя токены на генерацию.
function probe(cb) {
  if (!API_KEY) {
    cb(false);
    return;
  }
  let target;
  try {
    target = new URL(`${BASE_URL}/models`);
  } catch {
    cb(false);
    return;
  }
  const transport = target.protocol === 'http:' ? http : https;
  const req = transport.get(
    target,
    { headers: { Authorization: `Bearer ${API_KEY}` }, timeout: 5000 },
    (res) => {
      res.resume();
      cb(res.statusCode >= 200 && res.statusCode < 400);
    }
  );
  req.on('timeout', () => req.destroy());
  req.on('error', () => cb(false));
}

module.exports = {
  chatStream,
  chatStreamPatient,
  probe,
  stripSafety,
  RETRYABLE,
  UPSTREAM: BASE_URL,
  UPSTREAM_KEY: API_KEY,
  DEFAULT_MODEL,
};
