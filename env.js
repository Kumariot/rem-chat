// env.js — чтение .env без зависимостей.
//
// Подключается первой строкой в server.js и в скриптах входа: у них у всех должны
// быть одни и те же ключи, а таскать разбор файла в каждый — глупо. Раньше именно
// из-за этого сервер не видел TG_API_ID, хотя вход по QR его прекрасно читал.
//
// Переменные окружения, заданные снаружи, имеют приоритет, КРОМЕ уже загруженных
// из .env (они помечаются в process.__envFile). Так локальный .env не бьётся с
// продублированными ключами от банка переменных панели/платформы, но настоящие
// внешние значения (Railway и т.п.) по-прежнему перекрывают файл.

const fs = require('fs');
const path = require('path');

function load(file = path.join(__dirname, '.env')) {
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return {};
  }

  const fromFile = (process.__envFile = process.__envFile || new Set());
  const loaded = {};
  for (const line of raw.split('\n')) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    const [, key, value] = m;
    if (process.env[key] !== undefined && !fromFile.has(key)) continue;
    process.env[key] = value.replace(/^["']|["']$/g, '');
    fromFile.add(key);
    loaded[key] = process.env[key];
  }
  return loaded;
}

module.exports = { load };
