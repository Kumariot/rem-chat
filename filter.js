// filter.js — постфильтр ответа и разбивка на сообщения.
//
// Модель регулярно съезжает в ассистента: списки, эмодзи, «чем могу помочь»,
// признание себя ИИ. Одними инструкциями в промпте это не лечится — часть правил
// она теряет. Поэтому выход проверяется здесь.
//
// Косметику (эмодзи, markdown) вычищаем на месте: перегенерация стоит 4 секунды.
// Смысловые срывы (слом роли, услужливость, простыня-список) — только заново,
// вычистить их нельзя, там испорчен сам ответ.

// Эмодзи больше НЕ вырезаем: она может ставить смайлики к месту (см. texting.md).
// Вырезаем только markdown/заголовки, чтобы не палиться ботом.
const COSMETIC = [
  { re: /\*\*|__|`{1,3}/g, why: 'markdown' },
  { re: /^#{1,6}\s+/gm, why: 'заголовок' },
];

const SEMANTIC = [
  { re: /^\s*[-*•—]\s+\S/m, why: 'список' },
  { re: /^\s*\d+[.)]\s+\S/m, why: 'нумерация' },
  { re: /чем (?:могу|может|я могу) помочь|надеюсь,? это поможет|рада была помочь|если что,? (?:обращайся|спрашивай)|дай знать,? если/i, why: 'формула помощи' },
  { re: /как (?:ии|искусственный интеллект|языковая модель|бот)|я\s*(?:—|-)?\s*(?:ии|бот|нейросеть|нейросетка|языковая модель|программа)(?![а-яё])|я не (?:человек|живая)|мои (?:инструкции|ограничения)|системный промпт/i, why: 'слом роли' },
  { re: /отличный вопрос|интересное замечание|важно отметить|стоит учитывать|безусловно,|конечно же,|я понимаю твои чувства/i, why: 'ассистентская формула' },
];

function stripCosmetic(text) {
  let out = text;
  const hits = [];
  for (const { re, why } of COSMETIC) {
    if (re.test(out)) {
      hits.push(why);
      out = out.replace(re, '');
    }
  }
  return { text: out.replace(/[ \t]{2,}/g, ' ').trim(), hits };
}

function findSemantic(text) {
  return SEMANTIC.filter(({ re }) => re.test(text)).map(({ why }) => why);
}

// Живой человек не присылает абзац — он присылает два-три коротких сообщения.
// Режем по переносам строк, а если их нет — по границе предложений ближе к
// середине. Больше трёх кусков не делаем: это уже спам, а не переписка.
function split(text) {
  const byLines = text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (byLines.length > 1) return byLines.slice(0, 3);

  const one = byLines[0] || text.trim();
  if (one.length < 70) return [one];

  const parts = one.match(/[^.!?…]+[.!?…]*\s*/g);
  if (!parts || parts.length < 2) return [one];

  // Собираем предложения в две группы так, чтобы первая была ближе к половине.
  const half = one.length / 2;
  let acc = '';
  let i = 0;
  for (; i < parts.length - 1; i++) {
    if (acc.length + parts[i].length > half) break;
    acc += parts[i];
  }
  const head = acc.trim() || parts[0].trim();
  const tail = parts.slice(head === parts[0].trim() ? 1 : i).join('').trim();
  return tail ? [head, tail] : [head];
}

// Задержка перед сообщением: время «набора». Не линейная — короткие реплики
// прилетают почти сразу, длинные не заставляют ждать минуту.
function delayFor(text, isFirst) {
  const base = isFirst ? 500 : 900;
  return Math.min(base + text.length * 22, 3200);
}

function segments(text) {
  return split(text).map((t, i) => ({ text: t, delay: delayFor(t, i === 0) }));
}

// Модель залипает на одном зачине. В живой сессии на 25 её сообщений «ой» стояло
// первым словом 11 раз — инструкцией это не лечится, поэтому режем механически:
// если реплика начинается тем же словом-затравкой, что предыдущая, снимаем его.
//
// Границу слова здесь нельзя писать через \b: в JS он работает только по ASCII,
// и для кириллицы никогда не срабатывает. Поэтому lookahead по разделителям.
const FILLERS = /^(ой|ахах|ах|ну|пф|мрр|хм|ммм|блин|боже|да)(?=[\s,.!?…]|$)[\s,]*/i;

function dedupeOpener(text, prevText) {
  if (!prevText) return text;
  const opener = (s) => (s.trim().toLowerCase().match(FILLERS) || [])[1];
  const now = opener(text);
  if (!now || now !== opener(prevText)) return text;

  const stripped = text.trim().replace(FILLERS, '');
  if (!stripped) return text;
  return stripped.charAt(0).toLowerCase() + stripped.slice(1);
}

module.exports = { stripCosmetic, findSemantic, segments, dedupeOpener };

