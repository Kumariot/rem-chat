// vision.js — распознавание картинок через официальный DeepSeek Vision API.
//
// Используется ТОЛЬКО для групповых чатов (см. telegram.js): фото/стикер скачивается
// из Telegram, уходит в deepseek-flash и возвращает короткое описание. Это отдельный
// ключ и отдельный эндпоинт — не путать с River.ai, который картинки не принимает.

const https = require('https');
const { URL } = require('url');

const VISION_BASE = (process.env.VISION_BASE_URL || 'https://api.deepseek.com').replace(/\/+$/, '');
const VISION_KEY = process.env.VISION_API_KEY || '';
const VISION_MODEL = process.env.VISION_MODEL || 'deepseek-flash';

function postJson(target, payload, key) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const url = new URL(target);
    const req = https.request(
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          Authorization: `Bearer ${key}`,
        },
        timeout: 45000,
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          if (res.statusCode >= 400) {
            reject(new Error(`vision ${res.statusCode}: ${data.slice(0, 300)}`));
            return;
          }
          try {
            resolve(JSON.parse(data));
          } catch (e) {
            reject(new Error(`vision: не разобрать JSON (${e.message})`));
          }
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('vision timeout')));
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

// buffer — картинка (Buffer), mime — 'image/jpeg' и т.п. Возвращает строку-описание
// или '' если не получилось. Никаких исключений наружу: вызывающий просто пропустит.
async function describeImage(buffer, mime = 'image/jpeg') {
  if (!VISION_KEY || !buffer || !buffer.length) return '';
  const b64 = Buffer.from(buffer).toString('base64');
  const payload = {
    model: VISION_MODEL,
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text:
              'Опиши буквально, что на картинке, для друга в чате: 1-2 короткие фразы, ' +
              'по-человечески, без «на изображении». Если это мем — в чём суть и что за ' +
              'персонаж/надпись. Если скрин — что на нём. Коротко и по делу.',
          },
          { type: 'image_url', image_url: { url: `data:${mime};base64,${b64}` } },
        ],
      },
    ],
    // deepseek-flash — reasoning-модель: часть бюджета уходит во внутренние
    // рассуждения (reasoning_content). Мало токенов — content пуст (finish=length).
    max_tokens: 1200,
  };
  try {
    const r = await postJson(`${VISION_BASE}/chat/completions`, payload, VISION_KEY);
    const msg = r?.choices?.[0]?.message || {};
    let txt = String(msg.content || '').trim();
    // Если финального ответа нет, но модель наразмышляла — вытаскиваем последнюю
    // осмысленную фразу из reasoning_content.
    if (!txt && msg.reasoning_content) {
      const lines = String(msg.reasoning_content)
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.length > 20 && !/^\d+\./.test(l)); // без нумерованных пунктов-размышлений
      txt = (lines[lines.length - 1] || '').replace(/^[^:]{1,40}:\s*/, '').trim();
    }
    console.log(`vision: finish=${r?.choices?.[0]?.finish_reason} len=${txt.length}`);
    return txt;
  } catch (err) {
    console.log(`vision: ${err.message}`);
    return '';
  }
}

module.exports = { describeImage, VISION_MODEL, VISION_KEY: Boolean(VISION_KEY) };
