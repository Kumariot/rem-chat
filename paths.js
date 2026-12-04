// paths.js — где лежат данные и знания.
//
// Локально data/ рядом с исходниками. На хостинге (Railway и т.п.) её нужно
// выносить на постоянный диск (volume), иначе сессия Telegram и память пропадут
// при каждом редеплое. Путь задаётся переменной DATA_DIR; если она не задана —
// как раньше, ./data.
//
// Знания (knowledge/) — это тексты, их можно возить вместе с кодом, они не
// меняются во время работы. Поэтому они всегда рядом с исходниками.

const path = require('path');

const ROOT = __dirname;
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data');
const KNOWLEDGE_DIR = path.join(ROOT, 'knowledge');

module.exports = { ROOT, DATA_DIR, KNOWLEDGE_DIR };
