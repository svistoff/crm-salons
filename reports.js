// HTML-отчёты (кнопка «Сохранить в PDF» / печать браузера — без Chromium на VPS).
// Четыре вида: по администратору, по объекту, по сети, по клиентам.

const fetch = require('node-fetch');
const db = require('./db');
const { computeAdTrends, latestInsight } = require('./ad-trends');

const OPENAI_BASE = 'https://api.openai.com/v1';

// calls.started_at приходит от UIS в формате "YYYY-MM-DD HH:mm:ss" (см. telephony.js) —
// используем тот же формат здесь, иначе строковое сравнение в SQL съедет на границе периода.
function periodStart(period) {
  const days = period === 'month' ? 30 : 7;
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString().slice(0, 19).replace('T', ' ');
}

// Границы периода для отчёта. Поддерживает:
//   period=week|month          — как раньше (последние 7/30 дней)
//   date_from=ГГГГ-ММ-ДД&date_till=ГГГГ-ММ-ДД — произвольный период по датам
// Возвращает { from, till, label } — from/till в формате calls.started_at,
// label — человеческая подпись для шапки отчёта.
function reportRange(query) {
  const dateRe = /^\d{4}-\d{2}-\d{2}$/;
  const from = query.date_from;
  const till = query.date_till;
  if (dateRe.test(from || '') && dateRe.test(till || '')) {
    const [a, b] = from <= till ? [from, till] : [till, from];
    return {
      from: a + ' 00:00:00',
      till: b + ' 23:59:59',
      label: `${fmtRuDate(a)} — ${fmtRuDate(b)}`
    };
  }
  const period = query.period === 'month' ? 'month' : 'week';
  return {
    from: periodStart(period),
    till: null, // без верхней границы — как было
    label: period === 'month' ? 'месяц' : 'неделя'
  };
}

function fmtRuDate(d) {
  return `${d.slice(8, 10)}.${d.slice(5, 7)}.${d.slice(0, 4)}`;
}

function getAiSettings() {
  return db.prepare('SELECT * FROM ai_settings WHERE id = 1').get();
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
}

async function generateNarrative({ calls, contextLabel }) {
  const settings = getAiSettings();
  if (!settings.openai_api_key || calls.length === 0) {
    return { strengths: '—', weaknesses: '—', recommendations: '—', conclusion: 'Недостаточно данных за период.' };
  }
  const digest = calls.slice(0, 60).map(c => `Звонок #${c.id} (${c.started_at}), чек-лист ${c.checklist_score}/${c.checklist_total}: ${c.summary || '(нет резюме)'}`).join('\n');

  const resp = await fetch(`${OPENAI_BASE}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${settings.openai_api_key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: settings.analysis_model,
      messages: [
        { role: 'system', content: `Ты готовишь отчёт для владельца сети массажных салонов и сауны по звонкам ${contextLabel} за период. Отвечай строго JSON: {"strengths": string, "weaknesses": string, "recommendations": string, "conclusion": string}. Кратко и предметно, только по переданным данным, по-русски.` },
        { role: 'user', content: digest }
      ],
      response_format: { type: 'json_object' }
    })
  });
  const json = await resp.json();
  if (!resp.ok) throw new Error(json.error?.message || 'Ошибка OpenAI');
  const costUsd = ((json.usage?.prompt_tokens || 0) * 0.15 + (json.usage?.completion_tokens || 0) * 0.6) / 1_000_000;
  db.prepare('INSERT INTO ai_usage (call_id, kind, cost_usd) VALUES (NULL, ?, ?)').run('report', costUsd);
  try { return JSON.parse(json.choices[0].message.content); }
  catch { return { strengths: '—', weaknesses: '—', recommendations: '—', conclusion: 'Не удалось разобрать ответ ИИ.' }; }
}

function page(title, subtitle, bodyHtml) {
  return `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>
  body { font-family: -apple-system, Segoe UI, Arial, sans-serif; max-width: 960px; margin: 24px auto; color: #1a1a1a; }
  h1 { font-size: 22px; } h2 { font-size: 16px; margin-top: 28px; border-bottom: 1px solid #ddd; padding-bottom: 4px; }
  table { width: 100%; border-collapse: collapse; margin-top: 8px; }
  td, th { padding: 6px 8px; border-bottom: 1px solid #eee; font-size: 13px; text-align: left; vertical-align: top; }
  .bar { display:inline-block; width:120px; height:8px; background:#eee; border-radius:4px; overflow:hidden; vertical-align:middle; margin-right:6px; }
  .bar-fill { height:100%; background:#4a7; }
  .kpi { display:flex; gap:16px; flex-wrap:wrap; }
  .kpi div { background:#f6f6f6; border-radius:8px; padding:12px 16px; min-width:140px; }
  button { margin-top: 24px; padding: 10px 18px; font-size: 14px; cursor: pointer; }
  @media print { button { display: none; } }
</style></head>
<body>
  <h1>${esc(title)}</h1>
  <p>${subtitle}</p>
  ${bodyHtml}
  <button onclick="window.print()">Сохранить в PDF</button>
</body></html>`;
}

function kpiBlock(items) {
  return `<div class="kpi">${items.map(([label, value]) => `<div>${esc(label)}<br><b>${esc(value)}</b></div>`).join('')}</div>`;
}

// старые звонки хранят {state: yes|partial|no}, новые — {status: PASS|FAIL|PARTIAL|NA|UNCERTAIN}
function statusOf(item) {
  if (item.status) return item.status;
  if (item.state === 'yes') return 'PASS';
  if (item.state === 'partial') return 'PARTIAL';
  if (item.state === 'no') return 'FAIL';
  return 'UNCERTAIN';
}

// NA/UNCERTAIN не считаются ни выполнением, ни невыполнением — исключаются
// из знаменателя статистики (см. тех. задание "контекстная оценка", разделы 36-37)
function checklistFunnel(calls) {
  const byText = new Map();
  for (const c of calls) {
    if (!c.checklist_results) continue;
    for (const item of JSON.parse(c.checklist_results)) {
      if (!byText.has(item.text)) byText.set(item.text, { pass: 0, partial: 0, fail: 0, na: 0, uncertain: 0 });
      const status = statusOf(item);
      const agg = byText.get(item.text);
      if (status === 'PASS') agg.pass++;
      else if (status === 'PARTIAL') agg.partial++;
      else if (status === 'FAIL') agg.fail++;
      else if (status === 'NA') agg.na++;
      else agg.uncertain++;
    }
  }
  return Array.from(byText.entries()).map(([text, agg]) => {
    const applicable = agg.pass + agg.partial + agg.fail;
    const pct = applicable ? Math.round(((agg.pass + agg.partial * 0.5) / applicable) * 100) : 0;
    return { text, pct, applicable, ...agg };
  }).sort((a, b) => a.pct - b.pct);
}

function funnelTable(funnel) {
  const rows = funnel.map(f => `
    <tr><td>${esc(f.text)}</td>
    <td>${f.applicable ? `<div class="bar"><div class="bar-fill" style="width:${f.pct}%"></div></div>${f.pct}%` : '<span class="muted">не применялось</span>'}</td>
    <td>✅${f.pass} ⚠️${f.partial} ❌${f.fail}${f.na ? ` ➖${f.na}` : ''}${f.uncertain ? ` ❓${f.uncertain}` : ''}</td></tr>`).join('');
  return `<table><tr><th>Пункт</th><th>Выполнение (из применимых)</th><th>Детали</th></tr>${rows || '<tr><td colspan="3">Нет данных</td></tr>'}</table>`;
}

function narrativeBlocks(n) {
  return `
    <h2>Сильные стороны</h2><p>${esc(n.strengths)}</p>
    <h2>Слабые места</h2><p>${esc(n.weaknesses)}</p>
    <h2>Рекомендации</h2><p>${esc(n.recommendations)}</p>
    <h2>Вывод для владельца</h2><p>${esc(n.conclusion)}</p>`;
}

// та же тепловая шкала (красный->жёлтый->зелёный), что и в интерфейсе — вместо
// голой дроби "из применимых баллов", см. public/index.html's qualityColor()
function qualityColor(pct) {
  const stops = pct <= 50 ? [[0xdd,0x33,0x33],[0xc9,0x8a,0x00]] : [[0xc9,0x8a,0x00],[0x2a,0x9d,0x5c]];
  const t = pct <= 50 ? pct / 50 : (pct - 50) / 50;
  const [r1,g1,b1] = stops[0], [r2,g2,b2] = stops[1];
  const r = Math.round(r1 + (r2-r1)*t), g = Math.round(g1 + (g2-g1)*t), b = Math.round(b1 + (b2-b1)*t);
  return `rgb(${r},${g},${b})`;
}
function qualityBadge(score, total) {
  if (score == null || !total) return '—';
  const pct = Math.round((score / total) * 100);
  return `<span style="font-weight:600;color:${qualityColor(pct)}">${pct}%</span>`;
}

function callsTable(calls) {
  const rows = calls.slice(0, 100).map(c => {
    let criticalCount = 0;
    try { criticalCount = c.critical_errors ? JSON.parse(c.critical_errors).length : 0; } catch { /* noop */ }
    return `
    <tr>
      <td>${esc(c.started_at)}</td><td>${esc(c.salon_name || '')}</td>
      <td>${esc(c.matched_admin_name || c.detected_admin_name || '—')}</td>
      <td>${qualityBadge(c.checklist_score, c.checklist_total)}</td>
      <td>${criticalCount ? `⚠️${criticalCount}` : '—'}</td>
      <td>${esc(c.outcome || '—')}</td><td>${esc(c.summary || '')}</td>
    </tr>`;
  }).join('');
  return `<table><tr><th>Дата</th><th>Объект</th><th>Администратор</th><th>Чек-лист</th><th>Крит. ошибки</th><th>Исход</th><th>Резюме</th></tr>
    ${rows || '<tr><td colspan="7">Нет звонков за период</td></tr>'}</table>`;
}

// все звонки периода независимо от статуса обработки — для честного "Звонков"
// в KPI и для списка в отчёте (видно и звонки, которые ещё не обработаны/упали
// с ошибкой — не прячем проблему, а не только то, что ИИ успел разобрать)
function allCallsQuery(where, params) {
  return db.prepare(`
    SELECT c.*, s.name AS salon_name, a.name AS matched_admin_name,
      EXISTS(SELECT 1 FROM ad_phone_numbers an WHERE an.phone = c.dialed_number) AS is_ad_call
    FROM calls c JOIN salons s ON s.id = c.salon_id
    LEFT JOIN admins a ON a.id = c.matched_admin_id
    WHERE ${where}
    ORDER BY c.started_at DESC
  `).all(...params);
}

async function renderAdminReport(adminId, periodOrQuery) {
  // администратор не привязан к объекту — работает по всей сети,
  // поэтому в подписи отчёта перечисляем объекты, где реально были звонки за период
  const admin = db.prepare('SELECT * FROM admins WHERE id = ?').get(adminId);
  if (!admin) throw new Error('Администратор не найден');

  // период: строка 'week'/'month' (старый вызов) или объект query с датами
  const query = typeof periodOrQuery === 'string' ? { period: periodOrQuery } : (periodOrQuery || {});
  const range = reportRange(query);

  const calls = range.till
    ? allCallsQuery('c.matched_admin_id = ? AND c.started_at >= ? AND c.started_at <= ?', [adminId, range.from, range.till])
    : allCallsQuery('c.matched_admin_id = ? AND c.started_at >= ?', [adminId, range.from]);
  const doneCalls = calls.filter(c => c.status === 'done');
  // звонки на анкетный/рекламный номер оцениваются по отдельному чек-листу
  // "Анкета" (см. ai-processing.js) — не должны портить/улучшать общий Quality Score
  const scoredCalls = doneCalls.filter(c => !c.is_ad_call);
  const avgPct = scoredCalls.length ? Math.round(scoredCalls.reduce((s, c) => s + (c.checklist_score / (c.checklist_total || 1)), 0) / scoredCalls.length * 100) : 0;
  const noIntro = scoredCalls.filter(c => c.checklist_results && JSON.parse(c.checklist_results).some(i => /представ/i.test(i.text) && i.state === 'no')).length;
  const bookings = calls.filter(c => c.outcome === 'booking').length;
  const funnel = checklistFunnel(scoredCalls);
  const salonsTouched = [...new Set(calls.map(c => c.salon_name))].join(', ') || 'нет звонков за период';
  const narrative = await generateNarrative({ calls: doneCalls, contextLabel: `администратора ${admin.name} (${salonsTouched})` });

  const body = `
    <h2>KPI</h2>${kpiBlock([
      ['Звонков принято', calls.length],
      ['Средний % чек-листа', avgPct + '%'],
      ['Записей оформлено', bookings],
      ['Не представилась', noIntro]
    ])}
    <h2>Проблемные пункты чек-листа</h2>${funnelTable(funnel)}
    ${narrativeBlocks(narrative)}
    <h2>Звонки за период</h2>${callsTable(calls)}
  `;
  return page(`Отчёт по администратору: ${admin.name}`, `Объекты: ${esc(salonsTouched)} · Период: ${esc(range.label)}`, body);
}

// ===== Отчёт: анкетные звонки по салонам =====
// Показывает, как администраторы КОНКРЕТНОГО салона принимают звонки на
// анкетные (рекламные) номера — отдельно от обычных звонков в объект.
// Анкетный звонок определяется по calls.dialed_number из пула ad_phone_numbers,
// салон — по привязке номера на дату звонка (см. ad_number_salon_history),
// чтобы после перепривязки номера прошлые звонки не «переезжали».
async function renderAdCallsReport(salonId, query) {
  const range = reportRange(query || {});
  const salon = salonId ? db.prepare('SELECT * FROM salons WHERE id = ?').get(salonId) : null;
  if (salonId && !salon) throw new Error('Объект не найден');

  // все анкетные звонки периода (по нужному салону или по всей сети)
  const where = ['EXISTS (SELECT 1 FROM ad_phone_numbers an WHERE an.phone = c.dialed_number)'];
  const params = [range.from];
  where.push('c.started_at >= ?');
  if (range.till) { where.push('c.started_at <= ?'); params.push(range.till); }
  if (salonId) { where.push('c.salon_id = ?'); params.push(salonId); }

  const calls = db.prepare(`
    SELECT c.*, s.name AS salon_name, a.name AS matched_admin_name,
      an.label AS anketa_label, an.phone AS anketa_phone
    FROM calls c
    JOIN salons s ON s.id = c.salon_id
    LEFT JOIN admins a ON a.id = c.matched_admin_id
    LEFT JOIN ad_phone_numbers an ON an.phone = c.dialed_number
    WHERE ${where.join(' AND ')}
    ORDER BY c.started_at DESC
  `).all(...params);

  const doneCalls = calls.filter(c => c.status === 'done');
  const scored = doneCalls.filter(c => c.checklist_total > 0);
  const avgPct = scored.length
    ? Math.round(scored.reduce((s, c) => s + (c.checklist_score / (c.checklist_total || 1)), 0) / scored.length * 100)
    : null;
  const bookings = calls.filter(c => c.outcome === 'booking').length;
  const answered = calls.filter(c => c.is_answered).length;
  const missed = calls.length - answered;
  const guestsCame = new Set(calls.filter(c => c.guest_status === 'came').map(c => c.callback_call_id || c.id)).size;
  const criticalTotal = calls.reduce((s, c) => {
    try { return s + (c.critical_errors ? JSON.parse(c.critical_errors).length : 0); } catch { return s; }
  }, 0);

  // разбивка по администраторам этого салона
  const byAdmin = new Map();
  for (const c of calls) {
    const key = c.matched_admin_id || 0;
    const name = c.matched_admin_name || c.detected_admin_name || 'не определён';
    if (!byAdmin.has(key)) byAdmin.set(key, { name, calls: 0, answered: 0, scored: [], bookings: 0, came: 0, critical: 0 });
    const a = byAdmin.get(key);
    a.calls++;
    if (c.is_answered) a.answered++;
    if (c.checklist_total > 0) a.scored.push(c.checklist_score / c.checklist_total);
    if (c.outcome === 'booking') a.bookings++;
    if (c.guest_status === 'came') a.came++;
    try { a.critical += c.critical_errors ? JSON.parse(c.critical_errors).length : 0; } catch { /* noop */ }
  }
  const adminRows = [...byAdmin.values()]
    .sort((a, b) => b.calls - a.calls)
    .map(a => {
      const pct = a.scored.length ? Math.round(a.scored.reduce((s, v) => s + v, 0) / a.scored.length * 100) : null;
      return `<tr>
        <td>${esc(a.name)}</td>
        <td>${a.calls}</td>
        <td>${a.answered}</td>
        <td>${a.calls - a.answered || '—'}</td>
        <td>${pct == null ? '—' : `<span style="font-weight:600;color:${qualityColor(pct)}">${pct}%</span>`}</td>
        <td>${a.critical ? `⚠️${a.critical}` : '—'}</td>
        <td>${a.bookings || '—'}</td>
        <td>${a.came || '—'}</td>
      </tr>`;
    }).join('');

  // разбивка по анкетам (какой номер сколько звонков дал)
  const byAnketa = new Map();
  for (const c of calls) {
    const key = c.anketa_label || c.dialed_number || '—';
    if (!byAnketa.has(key)) byAnketa.set(key, { label: key, phone: c.anketa_phone || c.dialed_number, calls: 0, bookings: 0, came: 0 });
    const a = byAnketa.get(key);
    a.calls++;
    if (c.outcome === 'booking') a.bookings++;
    if (c.guest_status === 'came') a.came++;
  }
  const anketaRows = [...byAnketa.values()].sort((a, b) => b.calls - a.calls).map(a => `<tr>
    <td>${esc(a.label)}</td><td>${esc(a.phone || '—')}</td><td>${a.calls}</td>
    <td>${a.bookings || '—'}</td><td>${a.came || '—'}</td>
    <td>${a.calls ? Math.round(a.came / a.calls * 100) + '%' : '—'}</td>
  </tr>`).join('');

  const funnel = checklistFunnel(scored);
  const contextLabel = salon
    ? `по анкетным звонкам салона «${salon.name}»`
    : 'по анкетным звонкам всей сети';
  const narrative = await generateNarrative({ calls: doneCalls, contextLabel });

  const body = `
    <h2>KPI</h2>${kpiBlock([
      ['Анкетных звонков', calls.length],
      ['Принято', answered],
      ['Пропущено', missed],
      ['Средний % чек-листа', avgPct == null ? 'нет оценок' : avgPct + '%'],
      ['Критических ошибок', criticalTotal],
      ['Записей (по ИИ)', bookings],
      ['Гостей дошло', guestsCame]
    ])}
    ${scored.length === 0 ? `<p style="background:#fff6e0;padding:10px 14px;border-radius:8px">
      ⚠️ Чек-лист «Анкета» пока не заполнен — звонки не оцениваются по пунктам.
      Добавьте пункты в Настройки → Чек-листы → шаблон «Анкета», и здесь появится разбор по пунктам.</p>` : ''}
    <h2>По администраторам</h2>
    <table><tr><th>Администратор</th><th>Звонков</th><th>Принято</th><th>Пропущено</th><th>Чек-лист</th><th>Крит. ошибки</th><th>Записей</th><th>Гостей дошло</th></tr>
      ${adminRows || '<tr><td colspan="8">Нет анкетных звонков за период</td></tr>'}</table>
    <h2>По анкетам</h2>
    <table><tr><th>Анкета</th><th>Номер</th><th>Звонков</th><th>Записей</th><th>Гостей дошло</th><th>Конверсия</th></tr>
      ${anketaRows || '<tr><td colspan="6">Нет данных</td></tr>'}</table>
    ${funnel.length ? `<h2>Проблемные пункты чек-листа «Анкета»</h2>${funnelTable(funnel)}` : ''}
    ${narrativeBlocks(narrative)}
    <h2>Звонки за период</h2>${callsTable(calls)}
  `;
  const title = salon ? `Анкетные звонки: ${salon.name}` : 'Анкетные звонки по сети';
  return page(title, `Период: ${esc(range.label)} · только звонки на номера из пула анкет`, body);
}

async function renderSalonReport(salonId, period) {
  const salon = db.prepare('SELECT * FROM salons WHERE id = ?').get(salonId);
  if (!salon) throw new Error('Объект не найден');
  const since = periodStart(period);

  const calls = allCallsQuery('c.salon_id = ? AND c.started_at >= ?', [salonId, since]);
  const doneCalls = calls.filter(c => c.status === 'done');
  const missed = db.prepare(`SELECT COUNT(*) AS c FROM calls WHERE salon_id=? AND direction='in' AND is_answered=0 AND started_at >= ?`).get(salonId, since).c;
  const onTime = db.prepare(`SELECT COUNT(*) AS c FROM calls WHERE salon_id=? AND direction='in' AND is_answered=0 AND callback_status='on_time' AND started_at >= ?`).get(salonId, since).c;
  const late = db.prepare(`SELECT COUNT(*) AS c FROM calls WHERE salon_id=? AND direction='in' AND is_answered=0 AND callback_status='late' AND started_at >= ?`).get(salonId, since).c;
  const none = db.prepare(`SELECT COUNT(*) AS c FROM calls WHERE salon_id=? AND direction='in' AND is_answered=0 AND callback_status='none' AND started_at >= ?`).get(salonId, since).c;
  const bookings = calls.filter(c => c.outcome === 'booking').length;
  const conversion = calls.length ? Math.round((bookings / calls.length) * 100) : 0;
  // гости, которые реально дошли (отметка владельца в карточке звонка) —
  // в отличие от outcome='booking', где ИИ только услышал про запись
  const guestCame = new Set(calls.filter(c => c.guest_status === 'came').map(c => c.callback_call_id || c.id)).size;
  const guestCameAds = new Set(calls.filter(c => c.guest_status === 'came' && c.is_ad_call).map(c => c.callback_call_id || c.id)).size;
  const incoming = calls.filter(c => c.direction === 'in');
  const sourceRow = (label, list) => {
    const miss = list.filter(c => !c.is_answered).length;
    const book = list.filter(c => c.outcome === 'booking').length;
    const came = new Set(list.filter(c => c.guest_status === 'came').map(c => c.callback_call_id || c.id)).size;
    return `<tr><td>${label}</td><td>${list.length}</td><td>${list.length - miss}</td><td>${miss}</td><td>${book}</td><td>${came}</td></tr>`;
  };
  const sourceTable = `<table><tr><th>Откуда</th><th>Входящих</th><th>Принято</th><th>Пропущено</th><th>Записей (ИИ)</th><th>Гостей дошло</th></tr>
    ${sourceRow('Напрямую (номера салона, SIM, меню)', incoming.filter(c => !c.is_ad_call))}
    ${sourceRow('С анкет (номера из пула)', incoming.filter(c => c.is_ad_call))}
    ${sourceRow('<b>Всего</b>', incoming)}</table>`;

  // администратор больше не привязан к объекту — считаем тех, кто реально
  // принимал звонки этого объекта за период (по calls, а не по admins.salon_id);
  // анкетные звонки (отдельный чек-лист "Анкета") не портят/улучшают средний балл.
  // Мастера (role='master') в таблицу администраторов не идут — они не в зачёте,
  // но их звонки остаются в общих KPI и в списке звонков ниже.
  const byAdmin = db.prepare(`
    SELECT a.name, COUNT(c.id) AS calls_count, AVG(c.checklist_score * 1.0 / NULLIF(c.checklist_total,0)) AS avg_pct
    FROM calls c JOIN admins a ON a.id = c.matched_admin_id
    WHERE c.salon_id = ? AND c.status = 'done' AND c.started_at >= ?
      AND a.role <> 'master'
      AND NOT EXISTS (SELECT 1 FROM ad_phone_numbers an WHERE an.phone = c.dialed_number)
    GROUP BY a.id ORDER BY calls_count DESC
  `).all(salonId, since);

  const mastersCalls = db.prepare(`
    SELECT a.name, COUNT(c.id) AS calls_count
    FROM calls c JOIN admins a ON a.id = c.matched_admin_id
    WHERE c.salon_id = ? AND c.started_at >= ? AND a.role = 'master'
    GROUP BY a.id
  `).all(salonId, since);

  const funnel = checklistFunnel(doneCalls.filter(c => !c.is_ad_call));
  const narrative = await generateNarrative({ calls: doneCalls, contextLabel: `по объекту «${salon.name}»` });

  const adminRows = byAdmin.map(a => `<tr><td>${esc(a.name)}</td><td>${a.calls_count}</td><td>${a.avg_pct ? Math.round(a.avg_pct * 100) + '%' : '—'}</td></tr>`).join('');

  const body = `
    <h2>KPI</h2>${kpiBlock([
      ['Звонков', calls.length], ['Пропущено', missed],
      ['Перезвонили вовремя', onTime], ['Перезвонили позже', late], ['Не перезвонили', none],
      ['Конверсия в запись (ИИ)', conversion + '%'],
      ['Гостей дошло', guestCame + (incoming.length ? ` (${Math.round(guestCame / incoming.length * 100)}% от входящих)` : '')],
      ['Из них с анкет', guestCameAds]
    ])}
    <h2>Откуда входящие звонки</h2>${sourceTable}
    <h2>Администраторы, принимавшие звонки</h2>
    <table><tr><th>Имя</th><th>Звонков</th><th>Средний % чек-листа</th></tr>${adminRows || '<tr><td colspan="3">Нет данных</td></tr>'}</table>
    ${mastersCalls.length ? `<p style="color:#666;font-size:13px">Мастера (не в зачёте администраторов): ${mastersCalls.map(m => `${esc(m.name)} — ${m.calls_count}`).join(', ')}</p>` : ''}
    <h2>Проблемные пункты чек-листа</h2>${funnelTable(funnel)}
    ${narrativeBlocks(narrative)}
    <h2>Звонки за период</h2>${callsTable(calls)}
  `;
  return page(`Отчёт по объекту «${salon.name}»`, `Тип: ${salon.type === 'sauna' ? 'сауна' : 'салон'} · Период: ${period === 'month' ? 'месяц' : 'неделя'}`, body);
}

// только анкеты с флагами — полный тренд смотрится в разделе «Анкеты»;
// тренд всегда за 8 недель, независимо от периода отчёта
function adTrendBlock() {
  const trends = computeAdTrends();
  if (!trends.rows.length) return '';
  const insight = latestInsight();
  const flagged = trends.rows.filter(r => r.status === 'red' || r.status === 'yellow');
  const color = { red: '#d33', yellow: '#b58100' };
  const flaggedRows = flagged.map(r => `<tr>
    <td style="color:${color[r.status]};font-weight:600">${r.status === 'red' ? 'заменить?' : 'присмотреться'}</td>
    <td>${esc(r.label)}<br><span style="color:#888;font-size:11px">${esc(r.phone)}</span></td>
    <td>${r.counts.map(v => v === null ? '—' : v).join(' · ')}</td>
    <td>${esc(r.flags.filter(f => f.level === 'red' || f.level === 'yellow').map(f => f.text).join('; '))}</td>
  </tr>`).join('');
  const list = items => items.map(x => `<li><b>${esc(x.label)}</b> — ${esc(x.reason)}</li>`).join('');
  return `
    <h2>Тренд анкет</h2>
    <p style="font-size:13px">Вся сеть анкет за последние 7 дней: ${trends.network.last} звонков
      (${trends.network.change >= 0 ? '+' : ''}${Math.round(trends.network.change * 100)}% к среднему за 4 предыдущие недели).</p>
    ${insight ? `<p style="font-size:13px"><b>Вывод ИИ</b> (${esc(insight.created_at.slice(0, 10))}): ${esc(insight.summary)}</p>
      ${insight.replace.length ? `<p style="font-size:13px;margin-bottom:0"><b>Заменить:</b></p><ul style="font-size:13px">${list(insight.replace)}</ul>` : ''}
      ${insight.watch.length ? `<p style="font-size:13px;margin-bottom:0"><b>Присмотреться:</b></p><ul style="font-size:13px">${list(insight.watch)}</ul>` : ''}` : ''}
    ${flagged.length
      ? `<table><tr><th></th><th>Анкета</th><th>Звонки по неделям (${esc(trends.windows[0].label)} → ${esc(trends.windows[trends.windows.length - 1].label)})</th><th>Почему</th></tr>${flaggedRows}</table>`
      : '<p style="font-size:13px">Проблемных анкет нет.</p>'}
  `;
}

async function renderNetworkReport(period) {
  const since = periodStart(period);
  const salons = db.prepare('SELECT * FROM salons WHERE active = 1').all();
  const calls = allCallsQuery('c.started_at >= ?', [since]);
  const doneCalls = calls.filter(c => c.status === 'done');
  const missed = db.prepare(`SELECT COUNT(*) AS c FROM calls WHERE direction='in' AND is_answered=0 AND started_at >= ?`).get(since).c;
  const none = db.prepare(`SELECT COUNT(*) AS c FROM calls WHERE direction='in' AND is_answered=0 AND callback_status='none' AND started_at >= ?`).get(since).c;
  const bookings = calls.filter(c => c.outcome === 'booking').length;

  const perSalon = salons.map(s => {
    const sc = calls.filter(c => c.salon_id === s.id);
    const sMissed = db.prepare(`SELECT COUNT(*) AS c FROM calls WHERE salon_id=? AND direction='in' AND is_answered=0 AND started_at >= ?`).get(s.id, since).c;
    const sBookings = sc.filter(c => c.outcome === 'booking').length;
    return { name: s.name, calls: sc.length, missed: sMissed, bookings: sBookings, conv: sc.length ? Math.round(sBookings / sc.length * 100) : 0 };
  });

  const narrative = await generateNarrative({ calls: doneCalls, contextLabel: 'по всей сети (5 объектов)' });
  const rows = perSalon.map(s => `<tr><td>${esc(s.name)}</td><td>${s.calls}</td><td>${s.missed}</td><td>${s.bookings}</td><td>${s.conv}%</td></tr>`).join('');

  const body = `
    <h2>KPI сети</h2>${kpiBlock([
      ['Звонков', calls.length], ['Пропущено', missed], ['Не перезвонили', none],
      ['Записей', bookings], ['Конверсия', calls.length ? Math.round(bookings / calls.length * 100) + '%' : '0%']
    ])}
    <h2>Сравнение объектов</h2>
    <table><tr><th>Объект</th><th>Звонков</th><th>Пропущено</th><th>Записей</th><th>Конверсия</th></tr>${rows}</table>
    ${narrativeBlocks(narrative)}
  `;
  return page('Сводный отчёт по сети', `Период: ${period === 'month' ? 'месяц' : 'неделя'}`, body);
}

async function renderClientsReport(period) {
  const since = periodStart(period);
  const clients = db.prepare(`
    SELECT cl.*,
      (SELECT COUNT(*) FROM calls c WHERE c.client_id = cl.id AND c.started_at >= ?) AS calls_in_period,
      (SELECT COUNT(*) FROM visits v WHERE v.client_id = cl.id AND v.arrived = 1) AS visits_count,
      (SELECT COUNT(*) FROM bookings b WHERE b.client_id = cl.id) AS bookings_count
    FROM clients cl
  `).all(since);

  const activeInPeriod = clients.filter(c => c.calls_in_period > 0);
  const newClients = activeInPeriod.filter(c => c.visits_count === 0 && c.bookings_count <= 1).length;
  const repeat = activeInPeriod.length - newClients;

  const arrivedTotal = db.prepare(`SELECT COUNT(*) AS c FROM visits WHERE arrived = 1 AND visited_date >= date(?)`).get(since).c;
  const bookedTotal = db.prepare(`SELECT COUNT(*) AS c FROM bookings WHERE created_at >= ?`).get(since).c;
  const arrivalRate = bookedTotal ? Math.round((arrivedTotal / bookedTotal) * 100) : 0;

  const top = db.prepare(`
    SELECT cl.phone, cl.name, COUNT(v.id) AS visits FROM clients cl
    JOIN visits v ON v.client_id = cl.id AND v.arrived = 1
    GROUP BY cl.id ORDER BY visits DESC LIMIT 15
  `).all();

  const sleeping = db.prepare(`
    SELECT cl.phone, cl.name, MAX(v.visited_date) AS last_visit FROM clients cl
    JOIN visits v ON v.client_id = cl.id AND v.arrived = 1
    GROUP BY cl.id HAVING julianday('now') - julianday(last_visit) > 60
    ORDER BY last_visit ASC LIMIT 15
  `).all();

  const topRows = top.map(c => `<tr><td>${esc(c.name || '—')}</td><td>${esc(c.phone)}</td><td>${c.visits}</td></tr>`).join('');
  const sleepingRows = sleeping.map(c => `<tr><td>${esc(c.name || '—')}</td><td>${esc(c.phone)}</td><td>${esc(c.last_visit)}</td></tr>`).join('');

  const body = `
    <h2>KPI</h2>${kpiBlock([
      ['Новых клиентов', newClients], ['Повторных', repeat],
      ['Доля дошедших', arrivalRate + '%']
    ])}
    <h2>Топ клиентов по визитам</h2>
    <table><tr><th>Имя</th><th>Телефон</th><th>Визитов</th></tr>${topRows || '<tr><td colspan="3">Нет данных</td></tr>'}</table>
    <h2>«Спящие» клиенты (готовы к реактивации)</h2>
    <table><tr><th>Имя</th><th>Телефон</th><th>Последний визит</th></tr>${sleepingRows || '<tr><td colspan="3">Нет данных</td></tr>'}</table>
  `;
  return page('Отчёт по клиентам', `Период: ${period === 'month' ? 'месяц' : 'неделя'}`, body);
}

async function renderAdNumbersReport(period) {
  const since = periodStart(period);
  const rows = db.prepare(`
    SELECT an.id, an.phone, an.label, an.note, COUNT(c.id) AS calls
    FROM ad_phone_numbers an
    LEFT JOIN calls c ON c.dialed_number = an.phone AND c.started_at >= ?
    GROUP BY an.id
    ORDER BY calls DESC, an.label
  `).all(since);

  const totalCalls = rows.reduce((s, r) => s + r.calls, 0);
  const working = rows.filter(r => r.calls > 0).length;
  const maxVal = Math.max(1, ...rows.map(r => r.calls));

  const tableRows = rows.map(r => `
    <tr><td>${esc(r.label)}</td><td>${esc(r.phone)}</td>
    <td><div class="bar"><div class="bar-fill" style="width:${Math.round(r.calls / maxVal * 100)}%"></div></div>${r.calls}</td>
    <td>${r.note ? esc(r.note) : '—'}</td></tr>`).join('');

  // Динамика по дням для каждой анкеты отдельно — суммы выше не показывают,
  // подействовало ли изменение ставки/цены на конкретную анкету в конкретный
  // день; выходные подсвечены для сверки эффекта по будням/выходным.
  const dayRows = db.prepare(`
    SELECT an.id AS ad_id, substr(c.started_at,1,10) AS day, COUNT(*) AS calls
    FROM ad_phone_numbers an
    JOIN calls c ON c.dialed_number = an.phone AND c.started_at >= ?
    GROUP BY an.id, day
  `).all(since);

  const days = [];
  const cur = new Date(since.slice(0, 10) + 'T00:00:00Z');
  const endDay = new Date();
  while (cur <= endDay) { days.push(cur.toISOString().slice(0, 10)); cur.setUTCDate(cur.getUTCDate() + 1); }

  const countsByKey = new Map(dayRows.map(r => [`${r.ad_id}|${r.day}`, r.calls]));
  const isWeekend = d => { const wd = new Date(d + 'T00:00:00Z').getUTCDay(); return wd === 0 || wd === 6; };
  const dailyHeader = `<tr><th>Метка</th>${days.map(d => `<th style="text-align:center;${isWeekend(d) ? 'background:#fdf3d8' : ''}">${d.slice(8, 10)}.${d.slice(5, 7)}</th>`).join('')}</tr>`;
  const dailyBodyRows = rows.map(r => {
    const cells = days.map(d => {
      const c = countsByKey.get(`${r.id}|${d}`) || 0;
      return `<td style="text-align:center;${isWeekend(d) ? 'background:#fdf3d8' : ''}">${c || ''}</td>`;
    }).join('');
    return `<tr><td>${esc(r.label)}<br><span style="color:#888;font-size:11px">${esc(r.phone)}</span></td>${cells}</tr>`;
  }).join('');

  const body = `
    <h2>KPI</h2>${kpiBlock([
      ['Номеров в пуле', rows.length],
      ['Дали хотя бы один звонок', working],
      ['Всего звонков', totalCalls]
    ])}
    <h2>Звонки по анкетам/площадкам</h2>
    <table><tr><th>Метка</th><th>Номер</th><th>Звонков</th><th>Заметка</th></tr>
      ${tableRows || '<tr><td colspan="4">Номера ещё не добавлены (Настройки → Номера и анкеты)</td></tr>'}</table>
    ${adTrendBlock()}
    <h2>Динамика по дням (каждая анкета отдельно)</h2>
    <div style="overflow-x:auto"><table>${rows.length ? dailyHeader + dailyBodyRows : '<tr><td>Номера ещё не добавлены</td></tr>'}</table></div>
  `;
  return page('Отчёт по анкетам и номерам', `Период: ${period === 'month' ? 'месяц' : 'неделя'}`, body);
}

module.exports = { renderAdminReport, renderAdCallsReport, renderSalonReport, renderNetworkReport, renderClientsReport, renderAdNumbersReport };
