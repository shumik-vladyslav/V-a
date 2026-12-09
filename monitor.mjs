// Мониторинг новых вакансий Angular и уведомления в Telegram.
// Зависимостей нет, нужен Node.js 20+.
//
// Переменные окружения:
//   TELEGRAM_BOT_TOKEN  токен бота от @BotFather
//   TELEGRAM_CHAT_ID    ваш chat id
// Если их нет, скрипт работает в тестовом режиме: печатает новые вакансии в консоль
// и не меняет seen.json.

import { readFile, writeFile } from 'node:fs/promises';

const STATE_FILE = new URL('./seen.json', import.meta.url);
const MAX_IDS_PER_SOURCE = 3000;
const MAX_MESSAGES_PER_RUN = 30;
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

// ---------- Источники (здесь можно менять поиски) ----------
const SOURCES = [
  {
    id: 'dou',
    name: 'DOU',
    type: 'rss',
    url: 'https://jobs.dou.ua/vacancies/feeds/?remote&search=angular', // только удалённые
  },
  {
    id: 'djinni',
    name: 'Djinni',
    type: 'rss',
    url: 'https://djinni.co/jobs/rss/?all_keywords=angular&employment=remote',
  },
  {
    id: 'linkedin',
    name: 'LinkedIn',
    type: 'linkedin',
    // Тот же поиск, что и по вашей ссылке: Angular, geoId 91000007, за 24 часа, фильтр по зарплате.
    // f_WT=2 (Remote) LinkedIn без входа в аккаунт игнорирует, поэтому каждую новую вакансию
    // дополнительно проверяем по тексту описания (remoteOnly).
    remoteOnly: true,
    url:
      'https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search' +
      '?keywords=Angular&geoId=91000007&f_TPR=r86400&f_SAL=f_SA_id_225001%3A272001&f_WT=2&start=0',
  },
];

// ---------- Утилиты ----------
const decodeEntities = (s) =>
  s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');

const stripTags = (s) => decodeEntities(s).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

const escapeHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const pick = (block, re) => {
  const m = block.match(re);
  return m ? m[1] : '';
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchText(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9' },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

// ---------- Парсеры ----------
function parseRss(xml) {
  const items = [];
  for (const [, block] of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const link = decodeEntities(pick(block, /<link>([\s\S]*?)<\/link>/)).trim();
    const title = stripTags(pick(block, /<title>([\s\S]*?)<\/title>/));
    if (!link) continue;
    const cleanLink = link.split('?')[0];
    items.push({ id: cleanLink, title, link: cleanLink, extra: '' });
  }
  return items;
}

function parseLinkedIn(html) {
  const items = [];
  for (const block of html.split(/<li[\s>]/).slice(1)) {
    const jobId = pick(block, /urn:li:jobPosting:(\d+)/);
    if (!jobId) continue;
    const title = stripTags(pick(block, /class="base-search-card__title"[^>]*>([\s\S]*?)<\/h3>/));
    const company = stripTags(pick(block, /class="base-search-card__subtitle"[^>]*>([\s\S]*?)<\/h4>/));
    const location = stripTags(pick(block, /class="job-search-card__location"[^>]*>([\s\S]*?)<\/span>/));
    items.push({
      id: jobId,
      title: title || `Вакансия ${jobId}`,
      link: `https://www.linkedin.com/jobs/view/${jobId}/`,
      extra: [company, location].filter(Boolean).join(' · '),
    });
  }
  return items;
}

async function fetchSource(src) {
  const body = await fetchText(src.url);
  return src.type === 'linkedin' ? parseLinkedIn(body) : parseRss(body);
}

// ---------- Проверка «удалёнка или нет» по тексту вакансии LinkedIn ----------
const STRONG_REMOTE =
  /(fully|100\s?%|full|completely|entirely|remote[- ]only)[\s-]*remote|remote[- ](first|only)|work from anywhere|t[ée]l[ée]travail (complet|total|[àa] 100)|100\s?% t[ée]l[ée]travail|full t[ée]l[ée]travail|vollst[äa]ndig remote|100\s?% (zdalnie|zdalna)/;
const WEAK_REMOTE = /\bremote\b|t[ée]l[ée]travail|homeoffice|home office|zdaln/;
const NOT_REMOTE =
  /\bhybrid\b|hybride|on-?site\b|in the office|days? (per|a) week (in|at) (the |our )?office|pr[ée]sentiel|vor ort/;

function classifyRemote(title, description) {
  const text = `${title}\n${description}`.toLowerCase();
  if (STRONG_REMOTE.test(text)) return true;
  return WEAK_REMOTE.test(text) && !NOT_REMOTE.test(text);
}

async function isRemoteLinkedIn(item) {
  const html = await fetchText(`https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/${item.id}`);
  const markup = pick(html, /class="show-more-less-html__markup[^"]*"[^>]*>([\s\S]*?)<\/div>/);
  if (!markup) {
    // Разметка LinkedIn изменилась: лучше прислать лишнее, чем молча пропустить.
    console.warn(`[LinkedIn] не нашёл описание вакансии ${item.id}, отправляю без проверки`);
    return true;
  }
  return classifyRemote(item.title, stripTags(markup));
}

// ---------- Telegram ----------
async function sendTelegram(token, chatId, text) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      }),
    });
    if (res.ok) return;
    const data = await res.json().catch(() => ({}));
    if (res.status === 429 && data.parameters?.retry_after) {
      await sleep((data.parameters.retry_after + 1) * 1000);
      continue;
    }
    throw new Error(`Telegram ${res.status}: ${data.description ?? ''}`);
  }
  throw new Error('Telegram: слишком много повторов');
}

// ---------- Основная логика ----------
async function main() {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  const dryRun = !token || !chatId;
  if (dryRun) console.log('Тестовый режим: TELEGRAM_BOT_TOKEN или TELEGRAM_CHAT_ID не заданы.\n');

  let state = {};
  try {
    state = JSON.parse(await readFile(STATE_FILE, 'utf8'));
  } catch {
    /* первый запуск */
  }

  const fresh = []; // { src, item }
  const seeded = [];
  const report = []; // строки для тестового сообщения

  for (const src of SOURCES) {
    let items;
    try {
      items = await fetchSource(src);
    } catch (e) {
      console.warn(`[${src.name}] ошибка загрузки: ${e.message}`);
      report.push(`${src.name}: ошибка (${e.message})`);
      continue;
    }
    console.log(`[${src.name}] получено ${items.length}`);
    report.push(`${src.name}: ${items.length} вакансий на странице`);
    if (items.length === 0) continue;

    const known = state[src.id];
    if (!known) {
      // Первый удачный запрос к источнику: запоминаем всё, что есть сейчас, без уведомлений.
      state[src.id] = items.map((i) => i.id);
      seeded.push(`${src.name}: ${items.length}`);
      continue;
    }
    const knownSet = new Set(known);
    for (const item of items) if (!knownSet.has(item.id)) fresh.push({ src, item });
  }

  // Для источников с remoteOnly открываем каждую новую вакансию и проверяем, удалённая ли она.
  // Не удалённые запоминаем молча. Если LinkedIn не ответил, вакансия проверится в следующий запуск.
  const notRemote = [];
  {
    const passed = [];
    let blocked = false;
    for (const f of fresh) {
      if (!f.src.remoteOnly) {
        passed.push(f);
        continue;
      }
      if (blocked) continue;
      try {
        if (await isRemoteLinkedIn(f.item)) passed.push(f);
        else notRemote.push(f);
      } catch (e) {
        console.warn(`[${f.src.name}] не удалось проверить ${f.item.id}: ${e.message}. Повторю в следующий раз.`);
        blocked = true; // после отказа не дёргаем LinkedIn дальше в этом запуске
      }
      await sleep(1500);
    }
    fresh.length = 0;
    fresh.push(...passed);
  }
  if (notRemote.length) console.log(`Пропущено не удалённых: ${notRemote.length}`);

  console.log(`Новых: ${fresh.length}`);

  const testText =
    `🔔 <b>Тестовое сообщение: бот работает.</b>\n` +
    escapeHtml(report.join('\n')) +
    `\nНовых вакансий: ${fresh.length}`;

  if (dryRun) {
    for (const { src, item } of fresh) console.log(`• [${src.name}] ${item.title} ${item.extra}\n  ${item.link}`);
    for (const { src, item } of notRemote) console.log(`  (не remote) [${src.name}] ${item.title} ${item.extra}`);
    if (seeded.length) console.log(`Первый запуск, запомнено бы: ${seeded.join(', ')}`);
    if (process.env.TEST_MESSAGE === 'true') console.log(`\nТестовое сообщение:\n${testText}`);
    return;
  }

  if (process.env.TEST_MESSAGE === 'true') await sendTelegram(token, chatId, testText);

  for (const { src, item } of notRemote) state[src.id].push(item.id);

  if (seeded.length) {
    await sendTelegram(
      token,
      chatId,
      `✅ Мониторинг запущен. Уже есть вакансий: ${escapeHtml(seeded.join(', '))}.\nДальше буду присылать только новые.`,
    );
  }

  const toSend = fresh.slice(0, MAX_MESSAGES_PER_RUN);
  for (const { src, item } of toSend) {
    const text =
      `🆕 <b>${escapeHtml(src.name)}</b>\n` +
      `<a href="${escapeHtml(item.link)}">${escapeHtml(item.title)}</a>` +
      (item.extra ? `\n${escapeHtml(item.extra)}` : '');
    try {
      await sendTelegram(token, chatId, text);
      state[src.id].push(item.id); // помечаем как увиденное только после успешной отправки
    } catch (e) {
      console.warn(`Не удалось отправить: ${e.message}`);
    }
    await sleep(1100);
  }
  if (fresh.length > toSend.length) {
    // Остальное пришлём в следующий запуск.
    console.log(`Отложено до следующего запуска: ${fresh.length - toSend.length}`);
  }

  for (const id of Object.keys(state)) state[id] = state[id].slice(-MAX_IDS_PER_SOURCE);
  await writeFile(STATE_FILE, JSON.stringify(state, null, 1) + '\n');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
