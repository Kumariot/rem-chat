// memory.js — адаптер долговременной памяти.
//
// Интерфейс из двух методов зафиксирован с первого дня намеренно: он позволяет
// менять бэкенд, не переделывая проект. Этим и воспользовались — вместо
// TencentDB-Agent-Memory (пять сервисов в Docker, векторная база, многоагентная
// архитектура) память теперь на встроенном в Node SQLite: один файл, ноль
// зависимостей. Причина в масштабе: у нас одна переписка с одним человеком.
//
// Контракт:
//   get({ history, text }) -> Promise<string>   текст для блока «что ты знаешь про него»
//   put({ facts }) -> Promise<void>             сохранить новые факты
//
// REM_MEMORY=stub отключает память целиком, если надо сравнить поведение.

const stub = {
  backend: 'stub',
  async get() {
    return '';
  },
  async put() {},
  async refs() {
    return '';
  },
  async gossip() {
    return '';
  },
  async brief() {
    return '';
  },
  async rag() {
    return [];
  },
  knownPeople() {
    return [];
  },
  findPersonByName() {
    return null;
  },
  personFacts() {
    return '';
  },
  async addEpisode() {
    return false;
  },
  stats() {
    return { backend: 'stub', facts: 0, refs: 0, episodes: 0 };
  },
  forget() {
    return 0;
  },
};

function pick() {
  if (process.env.REM_MEMORY === 'stub') return stub;
  try {
    return require('./memory-sqlite');
  } catch (err) {
    console.warn(`Память на SQLite не поднялась (${err.message}), работаем без неё.`);
    return stub;
  }
}

module.exports = pick();
