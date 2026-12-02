#!/usr/bin/env node
// Монитор «появилась ли дешёвая модель с диаризацией» для разбора звонков.
//
// Раз в неделю (cron) проверяет каталог OpenRouter и присылает в Telegram
// уведомление, если появилась модель, которая:
//   1) принимает аудио на вход,
//   2) стоит не дороже порога за минуту аудио,
//   3) ещё не попадала в отчёт (состояние в data/diarization-watch.json).
//
// Запуск вручную:  node scripts/watch-diarization.js
// Только проверка без отправки: node scripts/watch-diarization.js --dry-run
//
// Настройки через .env (все необязательные):
//   TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID — куда слать (без них только лог)
//   DIARIZATION_MAX_USD_PER_MIN — порог цены, по умолчанию 0.02 ($1.2/час)
//   DIARIZATION_WATCH_STATE — путь к файлу состояния

const fs = require('fs');
const path = require('path');
const fetch = require('node-fetch');

const ROOT = path.join(__dirname, '..');

// .env читаем сами: cron запускает скрипт без окружения, а токены бота лежат
// в файле. Переменные окружения имеют приоритет над файлом.
(function loadEnv() {
  const envPath = path.join(ROOT, '.env');
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    let value = m[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[m[1]] === undefined) process.env[m[1]] = value;
  }
})();

const STATE_PATH = process.env.DIARIZATION_WATCH_STATE || path.join(ROOT, 'data', 'diarization-watch.json');
const MAX_USD_PER_MIN = Number(process.env.DIARIZATION_MAX_USD_PER_MIN || 0.02);
const DRY_RUN = process.argv.includes('--dry-run');

// Модели, которые заведомо не подходят: только текст/картинки, либо это
// чат-обёртки, а не распознавание речи. Список нужен, чтобы не спамить
// уведомлениями про обычные LLM с аудио-входом.
const EXCLUDE = /(tts|text-to-speech|audio-preview|realtime|live|omni|gpt-audio|voxtral-small)/i;

// Признаки того, что модель реально умеет размечать спикеров — по описанию
// в каталоге. OpenRouter отдаёт description, этого достаточно для фильтра.
const DIARIZATION_HINT = /(diariz|speaker|спикер|диаризац)/i;

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')); }
  catch { return { seen: [], last_run: null }; }
}

function saveState(state) {
  fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
}

async function fetchModels() {
  const resp = await fetch('https://openrouter.ai/api/v1/models', { timeout: 30000 });
  if (!resp.ok) throw new Error('OpenRouter models: HTTP ' + resp.status);
  const json = await resp.json();
  return json.data || [];
}

// Цена за минуту аудио. OpenRouter считает в токенах: у Gemini ~25 аудио-токенов
// в секунду, то есть 1500 токенов на минуту. Для моделей с фиксированной ценой
// за минуту (если появится поле) берём её напрямую.
function usdPerMinute(model) {
  const p = model.pricing || {};
  if (p.audio != null && Number(p.audio) > 0) return Number(p.audio) * 1500;
  if (p.prompt != null && Number(p.prompt) > 0) return Number(p.prompt) * 1500;
  return null;
}

function isAudioInput(model) {
  const mods = model.architecture && model.architecture.input_modalities;
  return Array.isArray(mods) && mods.includes('audio');
}

async function sendTelegram(text) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) {
    console.log('[watch] TELEGRAM_BOT_TOKEN/CHAT_ID не заданы — уведомление только в лог');
    return false;
  }
  const resp = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true })
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok || !json.ok) {
    console.error('[watch] Telegram error:', JSON.stringify(json));
    return false;
  }
  return true;
}

async function main() {
  const state = loadState();
  const seen = new Set(state.seen || []);
  const models = await fetchModels();

  const candidates = [];
  for (const m of models) {
    if (!isAudioInput(m)) continue;
    if (EXCLUDE.test(m.id)) continue;
    const perMin = usdPerMinute(m);
    if (perMin == null || perMin > MAX_USD_PER_MIN) continue;
    const desc = `${m.name || ''} ${m.description || ''}`;
    const diarizes = DIARIZATION_HINT.test(desc);
    candidates.push({ id: m.id, name: m.name, perMin, diarizes, desc: (m.description || '').slice(0, 200) });
  }

  // Новинки — те, что дешевле порога и ещё не встречались.
  // При самом первом запуске (файла состояния нет) ничего не шлём: иначе
  // в Telegram улетит список всех существующих моделей. Просто запоминаем их.
  const firstRun = !state.last_run;
  const fresh = firstRun ? [] : candidates.filter(c => !seen.has(c.id));
  // Отдельно — те, где явно упомянуты спикеры (это самое интересное)
  const freshWithDiarization = fresh.filter(c => c.diarizes);

  console.log(`[watch] моделей с аудио-входом дешевле $${MAX_USD_PER_MIN}/мин: ${candidates.length}`);
  if (firstRun) {
    console.log('[watch] первый запуск — запоминаю текущий список без уведомления');
  } else {
    console.log(`[watch] новых: ${fresh.length}, из них со спикерами в описании: ${freshWithDiarization.length}`);
  }

  if (fresh.length) {
    const lines = fresh
      .sort((a, b) => a.perMin - b.perMin)
      .slice(0, 15)
      .map(c => `• <code>${c.id}</code> — $${c.perMin.toFixed(4)}/мин${c.diarizes ? ' 🎤 спикеры' : ''}`);
    const header = freshWithDiarization.length
      ? '🎤 <b>Появились модели с разметкой спикеров</b>'
      : '🆕 <b>Новые дешёвые модели с аудио-входом</b>';
    const text = `${header}\n\n${lines.join('\n')}\n\nПорог: $${MAX_USD_PER_MIN}/мин ($${(MAX_USD_PER_MIN * 60).toFixed(2)}/час).\nПроверить: https://openrouter.ai/models?fmt=table&input_modalities=audio`;
    if (DRY_RUN) {
      console.log('\n--- уведомление (dry-run) ---\n' + text);
    } else {
      const sent = await sendTelegram(text);
      console.log(`[watch] уведомление ${sent ? 'отправлено' : 'НЕ отправлено'}`);
    }
  } else {
    console.log('[watch] новых подходящих моделей нет');
  }

  if (!DRY_RUN) {
    state.seen = [...new Set([...(state.seen || []), ...candidates.map(c => c.id)])];
    state.last_run = new Date().toISOString();
    saveState(state);
  }
}

main().catch(err => {
  console.error('[watch] ошибка:', err.message);
  process.exit(1);
});
