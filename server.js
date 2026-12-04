// .env читаем сами, без пакета dotenv: файл простой (KEY=value), а лишняя
// зависимость в проде не нужна. Переменные из окружения имеют приоритет —
// так pm2/системные настройки продолжают работать как раньше.
(function loadEnv() {
  const fs = require('fs');
  const envPath = require('path').join(__dirname, '.env');
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    const key = m[1];
    let value = m[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
})();

const express = require('express');
const cookieParser = require('cookie-parser');
const bcrypt = require('bcryptjs');
const path = require('path');
const XLSX = require('xlsx');
const multer = require('multer');
const db = require('./db');
const auth = require('./auth');
const { getEffectiveChecklist, adminForUser, canAccessSalon, findOrCreateClient, normalizePhone, reapplyForwarding } = require('./lib');

const app = express();
const PORT = process.env.PORT || 3002;

app.use(express.json());
app.use(cookieParser());
app.use(express.static(path.join(__dirname, 'public')));

// ---------- auth ----------
app.post('/api/login', auth.login);
app.post('/api/logout', auth.logout);
app.get('/api/me', auth.requireAuth, (req, res) => {
  const admin = req.user.role === 'staff' ? adminForUser(req.user.id) : null;
  res.json({ ...req.user, salon_id: admin ? admin.salon_id : null, admin_id: admin ? admin.id : null });
});

// вебхук МегаФон ВАТС (Fuckwell) — без входа в CRM, авторизация по crm_token в теле
app.post('/api/megafon', express.urlencoded({ extended: false }), require('./fuckwell/webhook').megafonWebhook);

app.use('/api', auth.requireAuth);
app.use('/api/fw', auth.requireAdmin, require('./fuckwell/routes'));
app.use('/api/tracking', auth.requireAdmin, require('./calltracking'));
app.use('/api/dynamics', auth.requireAdmin, require('./dynamics'));
app.use('/api/positions', auth.requireAdmin, require('./positions'));

function formatCall(c) {
  return { ...c, checklist_results: c.checklist_results ? JSON.parse(c.checklist_results) : null };
}

// ================= САЛОНЫ / ОБЪЕКТЫ =================
app.get('/api/salons', (req, res) => {
  if (req.user.role === 'admin') {
    const includeArchived = req.query.all === '1';
    const rows = includeArchived
      ? db.prepare('SELECT * FROM salons ORDER BY active DESC, name').all()
      : db.prepare('SELECT * FROM salons WHERE active = 1 ORDER BY name').all();
    return res.json(rows);
  }
  const admin = adminForUser(req.user.id);
  if (!admin) return res.json([]);
  res.json(db.prepare('SELECT * FROM salons WHERE id = ?').all(admin.salon_id));
});

app.post('/api/salons', auth.requireAdmin, (req, res) => {
  const { name, address, phone, uis_line_id, type } = req.body || {};
  if (!name || !phone) return res.status(400).json({ error: 'Название и телефон обязательны' });
  const info = db.prepare('INSERT INTO salons (name, address, phone, uis_line_id, type) VALUES (?, ?, ?, ?, ?)')
    .run(name.trim(), address || null, phone.trim(), uis_line_id || null, type === 'sauna' ? 'sauna' : 'salon');
  res.json(db.prepare('SELECT * FROM salons WHERE id = ?').get(info.lastInsertRowid));
});

app.put('/api/salons/:id', auth.requireAdmin, (req, res) => {
  const salon = db.prepare('SELECT * FROM salons WHERE id = ?').get(req.params.id);
  if (!salon) return res.status(404).json({ error: 'Объект не найден' });
  const { name, address, phone, uis_line_id, type, active } = req.body || {};
  db.prepare('UPDATE salons SET name=?, address=?, phone=?, uis_line_id=?, type=?, active=? WHERE id=?')
    .run(
      name ?? salon.name, address ?? salon.address, phone ?? salon.phone,
      uis_line_id ?? salon.uis_line_id, type === 'sauna' || type === 'salon' ? type : salon.type,
      active === undefined ? salon.active : (active ? 1 : 0),
      salon.id
    );
  res.json(db.prepare('SELECT * FROM salons WHERE id = ?').get(salon.id));
});

// удаление объекта = архивация (номер освобождается, история сохраняется)
app.delete('/api/salons/:id', auth.requireAdmin, (req, res) => {
  const salon = db.prepare('SELECT * FROM salons WHERE id = ?').get(req.params.id);
  if (!salon) return res.status(404).json({ error: 'Объект не найден' });
  db.prepare('UPDATE salons SET active = 0 WHERE id = ?').run(salon.id);
  res.json({ ok: true, archived: true });
});

// переключить объект между общим шаблоном чек-листа и приватным списком
app.put('/api/salons/:id/checklist-mode', auth.requireAdmin, (req, res) => {
  const salon = db.prepare('SELECT * FROM salons WHERE id = ?').get(req.params.id);
  if (!salon) return res.status(404).json({ error: 'Объект не найден' });
  const mode = req.body?.mode === 'custom' ? 'custom' : 'template';

  if (mode === 'custom' && salon.checklist_mode !== 'custom') {
    // делаем приватный снимок текущего эффективного чек-листа объекта
    const effective = getEffectiveChecklist(salon);
    const insert = db.prepare('INSERT INTO checklist_items (template, salon_id, text, position) VALUES (NULL, ?, ?, ?)');
    effective.forEach((item, i) => insert.run(salon.id, item.text, i));
  }
  if (mode === 'template' && salon.checklist_mode === 'custom') {
    // прячем приватные пункты объекта, чтобы не задваивались с шаблоном при возврате
    db.prepare('UPDATE checklist_items SET active = 0 WHERE salon_id = ?').run(salon.id);
  }

  db.prepare('UPDATE salons SET checklist_mode = ? WHERE id = ?').run(mode, salon.id);
  res.json({ ok: true });
});

// доп. номера объекта (например, с разных рекламных площадок с переадресацией на салон) —
// звонки на любой из них будут распознаны как звонки этому объекту, см. telephony.js
app.get('/api/salons/:id/phones', auth.requireAdmin, (req, res) => {
  res.json(db.prepare('SELECT * FROM salon_phone_numbers WHERE salon_id = ? ORDER BY id').all(req.params.id));
});

app.post('/api/salons/:id/phones', auth.requireAdmin, (req, res) => {
  const { phone, note } = req.body || {};
  if (!phone) return res.status(400).json({ error: 'Укажите номер' });
  const info = db.prepare('INSERT INTO salon_phone_numbers (salon_id, phone, note) VALUES (?, ?, ?)')
    .run(req.params.id, phone.trim(), note || null);
  res.json(db.prepare('SELECT * FROM salon_phone_numbers WHERE id = ?').get(info.lastInsertRowid));
});

app.delete('/api/salons/:salonId/phones/:phoneId', auth.requireAdmin, (req, res) => {
  db.prepare('DELETE FROM salon_phone_numbers WHERE id = ? AND salon_id = ?').run(req.params.phoneId, req.params.salonId);
  res.json({ ok: true });
});

// метки UIS для этого салона (employee_full_name / action_name — см. telephony.js
// resolveSalonByEmployees / resolveSalonByLegs), нужны только для номеров с общим меню
app.get('/api/salons/:id/labels', auth.requireAdmin, (req, res) => {
  res.json(db.prepare('SELECT * FROM salon_uis_labels WHERE salon_id = ? ORDER BY id').all(req.params.id));
});

app.post('/api/salons/:id/labels', auth.requireAdmin, (req, res) => {
  const { label } = req.body || {};
  if (!label) return res.status(400).json({ error: 'Укажите метку' });
  const info = db.prepare('INSERT INTO salon_uis_labels (salon_id, label) VALUES (?, ?)').run(req.params.id, label.trim());
  res.json(db.prepare('SELECT * FROM salon_uis_labels WHERE id = ?').get(info.lastInsertRowid));
});

app.delete('/api/salons/:salonId/labels/:labelId', auth.requireAdmin, (req, res) => {
  db.prepare('DELETE FROM salon_uis_labels WHERE id = ? AND salon_id = ?').run(req.params.labelId, req.params.salonId);
  res.json({ ok: true });
});

// переадресация объекта на другой по расписанию (см. salon_forwarding в db.js)
app.get('/api/salons/:id/forwarding', auth.requireAdmin, (req, res) => {
  res.json(db.prepare(`
    SELECT f.*, s.name AS target_name FROM salon_forwarding f JOIN salons s ON s.id = f.target_salon_id
    WHERE f.salon_id = ? ORDER BY f.id
  `).all(req.params.id));
});

app.post('/api/salons/:id/forwarding', auth.requireAdmin, (req, res) => {
  const salonId = Number(req.params.id);
  const { target_salon_id, weekdays, time_from, time_till } = req.body || {};
  const targetId = Number(target_salon_id);
  const days = Array.isArray(weekdays) ? [...new Set(weekdays.map(Number).filter(d => d >= 1 && d <= 7))].sort() : [];
  const timeRe = /^([01]\d|2[0-3]):[0-5]\d$/;
  if (!targetId || targetId === salonId || !db.prepare('SELECT 1 FROM salons WHERE id = ?').get(targetId)) {
    return res.status(400).json({ error: 'Выберите другой объект, куда идёт переадресация' });
  }
  if (!days.length) return res.status(400).json({ error: 'Отметьте хотя бы один день недели' });
  if (!timeRe.test(time_from || '') || !timeRe.test(time_till || '')) return res.status(400).json({ error: 'Укажите время в формате ЧЧ:ММ' });
  const info = db.prepare('INSERT INTO salon_forwarding (salon_id, target_salon_id, weekdays, time_from, time_till) VALUES (?, ?, ?, ?, ?)')
    .run(salonId, targetId, days.join(','), time_from, time_till);
  res.json(db.prepare('SELECT * FROM salon_forwarding WHERE id = ?').get(info.lastInsertRowid));
});

app.delete('/api/salons/:salonId/forwarding/:ruleId', auth.requireAdmin, (req, res) => {
  db.prepare('DELETE FROM salon_forwarding WHERE id = ? AND salon_id = ?').run(req.params.ruleId, req.params.salonId);
  res.json({ ok: true });
});

// пересчитать уже накопленные звонки по текущим правилам переадресации
app.post('/api/forwarding/reapply', auth.requireAdmin, (req, res) => {
  const days = Math.min(365, Math.max(1, Number(req.body?.days) || 30));
  const since = new Date(Date.now() + getTzOffset() * 3600000 - days * 24 * 3600000).toISOString().slice(0, 19).replace('T', ' ');
  res.json({ days, ...reapplyForwarding(since) });
});

// номера с общим голосовым меню на несколько объектов (см. telephony.js resolveSalonByLegs)
app.get('/api/ivr-numbers', auth.requireAdmin, (req, res) => {
  res.json(db.prepare('SELECT * FROM shared_ivr_numbers ORDER BY id').all());
});

app.post('/api/ivr-numbers', auth.requireAdmin, (req, res) => {
  const { phone, note } = req.body || {};
  if (!phone) return res.status(400).json({ error: 'Укажите номер' });
  const info = db.prepare('INSERT INTO shared_ivr_numbers (phone, note) VALUES (?, ?)').run(phone.trim(), note || null);
  res.json(db.prepare('SELECT * FROM shared_ivr_numbers WHERE id = ?').get(info.lastInsertRowid));
});

app.delete('/api/ivr-numbers/:id', auth.requireAdmin, (req, res) => {
  db.prepare('DELETE FROM shared_ivr_numbers WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

// номера заведомо чужого бизнеса на общем аккаунте UIS — не тянуть и не логировать
app.get('/api/excluded-numbers', auth.requireAdmin, (req, res) => {
  res.json(db.prepare('SELECT * FROM excluded_call_numbers ORDER BY id').all());
});

app.post('/api/excluded-numbers', auth.requireAdmin, (req, res) => {
  const { phone, note } = req.body || {};
  if (!phone) return res.status(400).json({ error: 'Укажите номер' });
  const info = db.prepare('INSERT INTO excluded_call_numbers (phone, note) VALUES (?, ?)').run(phone.trim(), note || null);
  res.json(db.prepare('SELECT * FROM excluded_call_numbers WHERE id = ?').get(info.lastInsertRowid));
});

app.delete('/api/excluded-numbers/:id', auth.requireAdmin, (req, res) => {
  db.prepare('DELETE FROM excluded_call_numbers WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

// номера, с которых звонки не учитываются в статистике (например, тестовые
// звонки владельца проверить связь с админом) — фильтр по номеру ЗВОНЯЩЕГО
app.get('/api/excluded-caller-numbers', auth.requireAdmin, (req, res) => {
  res.json(db.prepare('SELECT * FROM excluded_caller_numbers ORDER BY id').all());
});

app.post('/api/excluded-caller-numbers', auth.requireAdmin, (req, res) => {
  const { phone, note } = req.body || {};
  if (!phone) return res.status(400).json({ error: 'Укажите номер' });
  const info = db.prepare('INSERT INTO excluded_caller_numbers (phone, note) VALUES (?, ?)').run(phone.trim(), note || null);
  res.json(db.prepare('SELECT * FROM excluded_caller_numbers WHERE id = ?').get(info.lastInsertRowid));
});

app.delete('/api/excluded-caller-numbers/:id', auth.requireAdmin, (req, res) => {
  db.prepare('DELETE FROM excluded_caller_numbers WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

// Пул номеров из рекламы/анкет с произвольной меткой — только для отчёта
// "сколько звонков дала каждая анкета", к резолюции салона отношения не имеет.
app.get('/api/ad-numbers', auth.requireAdmin, (req, res) => {
  res.json(db.prepare(`
    SELECT an.*, s.name AS salon_name FROM ad_phone_numbers an
    LEFT JOIN salons s ON s.id = an.salon_id ORDER BY an.label, an.phone
  `).all());
});

// Перепривязка анкетного номера к другому салону.
// ВАЖНО: история звонков НЕ переписывается — у нового салона начинается своя
// история, а прошлые звонки остаются за тем салоном, который их принимал.
// В ad_number_salon_history фиксируем, с какой даты номер принадлежит салону,
// чтобы отчёты за прошлые периоды не «поехали» после перепривязки.
function assignAdNumberCalls(phone, salonId, validFrom) {
  const from = validFrom || new Date().toISOString().slice(0, 10);
  // закрываем предыдущую запись истории и открываем новую
  db.prepare(`INSERT INTO ad_number_salon_history (phone, salon_id, valid_from) VALUES (?, ?, ?)`)
    .run(phone, salonId, from);
  // пересчитываем переадресации — они зависят от того, за кем числится номер
  reapplyForwarding('2000-01-01 00:00:00');
}

// За кем числить анкетный звонок: смотрим историю привязок номера на дату
// звонка. Если звонок старше самой ранней записи истории (номер завели до
// появления таблицы) — берём самую раннюю запись, а не текущую привязку:
// иначе после перепривязки старые звонки «уехали» бы в новый салон.
function salonForAdCallAt(phone, startedAt) {
  const day = (startedAt || '').slice(0, 10);
  if (!day) return null;
  const hist = db.prepare(`
    SELECT salon_id FROM ad_number_salon_history
    WHERE phone = ? AND valid_from <= ?
    ORDER BY valid_from DESC, id DESC LIMIT 1
  `).get(phone, day);
  if (hist) return hist.salon_id;
  const earliest = db.prepare(`
    SELECT salon_id FROM ad_number_salon_history
    WHERE phone = ? ORDER BY valid_from ASC, id ASC LIMIT 1
  `).get(phone);
  if (earliest) return earliest.salon_id;
  const cur = db.prepare('SELECT salon_id FROM ad_phone_numbers WHERE phone = ?').get(phone);
  return cur ? cur.salon_id : null;
}
function validSalonId(value) {
  if (value === null || value === '' || value === undefined) return null;
  const id = Number(value);
  return db.prepare('SELECT 1 FROM salons WHERE id = ?').get(id) ? id : undefined;
}

app.post('/api/ad-numbers', auth.requireAdmin, (req, res) => {
  const { phone, label, note } = req.body || {};
  if (!phone || !label) return res.status(400).json({ error: 'Укажите номер и метку (название анкеты)' });
  const norm = normalizePhone(phone);
  if (!norm) return res.status(400).json({ error: 'Некорректный номер' });
  const salonId = validSalonId(req.body.salon_id);
  if (salonId === undefined) return res.status(400).json({ error: 'Салон не найден' });
  if (db.prepare('SELECT 1 FROM ad_phone_numbers WHERE phone = ?').get(norm)) return res.status(400).json({ error: 'Такой номер уже добавлен' });
  try {
    const info = db.prepare('INSERT INTO ad_phone_numbers (phone, label, note, salon_id) VALUES (?, ?, ?, ?)').run(norm, label.trim(), note || null, salonId);
    // для новой анкеты история начинается с даты размещения (или с сегодня)
    if (salonId) assignAdNumberCalls(norm, salonId, req.body.placed_at || new Date().toISOString().slice(0, 10));
    res.json(db.prepare('SELECT * FROM ad_phone_numbers WHERE id = ?').get(info.lastInsertRowid));
  } catch (e) {
    res.status(400).json({ error: 'Такой номер уже добавлен' });
  }
});

app.put('/api/ad-numbers/:id', auth.requireAdmin, (req, res) => {
  const row = db.prepare('SELECT * FROM ad_phone_numbers WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Не найдено' });
  const body = req.body || {};
  let placedAt = row.placed_at;
  if ('placed_at' in body) {
    if (body.placed_at && !/^\d{4}-\d{2}-\d{2}$/.test(body.placed_at)) return res.status(400).json({ error: 'Дата в формате ГГГГ-ММ-ДД' });
    placedAt = body.placed_at || null;
  }
  let phone = row.phone;
  if (body.phone !== undefined) {
    phone = normalizePhone(body.phone);
    if (!phone) return res.status(400).json({ error: 'Некорректный номер' });
    if (db.prepare('SELECT 1 FROM ad_phone_numbers WHERE phone = ? AND id != ?').get(phone, row.id)) return res.status(400).json({ error: 'Такой номер уже добавлен' });
  }
  const label = body.label !== undefined ? String(body.label).trim() : row.label;
  if (!label) return res.status(400).json({ error: 'Метка не может быть пустой' });
  let salonId = row.salon_id;
  if ('salon_id' in body) {
    salonId = validSalonId(body.salon_id);
    if (salonId === undefined) return res.status(400).json({ error: 'Салон не найден' });
  }
  db.prepare('UPDATE ad_phone_numbers SET label=?, phone=?, note=?, placed_at=?, salon_id=? WHERE id=?')
    .run(label, phone, body.note !== undefined ? (String(body.note).trim() || null) : row.note, placedAt, salonId, row.id);
  // при смене салона фиксируем дату перепривязки: с этого дня номер числится
  // за новым салоном, а прошлые звонки остаются за старым (история не переезжает)
  if (salonId && salonId !== row.salon_id) {
    assignAdNumberCalls(phone, salonId, body.salon_from || new Date().toISOString().slice(0, 10));
  }
  res.json(db.prepare('SELECT * FROM ad_phone_numbers WHERE id = ?').get(row.id));
});

const adTrends = require('./ad-trends');
app.get('/api/ad-numbers/trends', auth.requireAdmin, (req, res) => {
  res.json({ ...adTrends.computeAdTrends(), insight: adTrends.latestInsight() });
});
app.post('/api/ad-numbers/trends/insight', auth.requireAdmin, (req, res) => {
  adTrends.generateAdInsight()
    .then(insight => res.json(insight))
    .catch(err => res.status(500).json({ error: err.message }));
});

app.delete('/api/ad-numbers/:id', auth.requireAdmin, (req, res) => {
  db.prepare('DELETE FROM ad_phone_numbers WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

// отчёт "сколько звонков на какую анкету/площадку" — период today/week/month
// либо произвольный диапазон дат (date_from/date_till), для взгляда назад
app.get('/api/ad-numbers/report', auth.requireAdmin, (req, res) => {
  let from, till;
  if (req.query.date_from && req.query.date_till) {
    from = req.query.date_from;
    till = req.query.date_till;
  } else {
    const period = ['today', 'week', 'month'].includes(req.query.period) ? req.query.period : 'week';
    ({ from, till } = periodBounds(period, getTzOffset()));
  }
  // guests_came — гости, которые реально дошли после звонка на эту анкету
  // (отметка владельца в карточке звонка). Звонок на анкету — источник трафика,
  // поэтому конверсия считается от звонков, а не от записей ИИ.
  const rows = db.prepare(`
    SELECT an.id, an.phone, an.label, an.note, COUNT(c.id) AS calls,
      COUNT(DISTINCT CASE WHEN c.guest_status = 'came' THEN COALESCE(cb.id, c.id) END) AS guests_came
    FROM ad_phone_numbers an
    LEFT JOIN calls c ON c.dialed_number = an.phone AND c.started_at >= ? AND c.started_at <= ?
    LEFT JOIN calls cb ON cb.id = c.callback_call_id
    GROUP BY an.id
    ORDER BY calls DESC, an.label
  `).all(from, till);
  res.json({ from, till, rows });
});

// динамика по дням суммарно для всего пула анкет/номеров (для графика на дашборде)
app.get('/api/ad-numbers/timeseries', auth.requireAdmin, (req, res) => {
  const period = ['week', 'month'].includes(req.query.period) ? req.query.period : 'week';
  const { from, till } = periodBounds(period, getTzOffset());
  const rows = db.prepare(`
    SELECT substr(c.started_at,1,10) AS day, COUNT(*) AS calls
    FROM calls c
    JOIN ad_phone_numbers an ON an.phone = c.dialed_number
    WHERE c.started_at >= ? AND c.started_at <= ?
    GROUP BY day
  `).all(from, till);
  const byDay = new Map(rows.map(r => [r.day, r.calls]));

  const days = [];
  const cur = new Date(from.slice(0, 10) + 'T00:00:00Z');
  const end = new Date(till.slice(0, 10) + 'T00:00:00Z');
  while (cur <= end) {
    const key = cur.toISOString().slice(0, 10);
    days.push({ day: key, calls: byDay.get(key) || 0 });
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  res.json({ period, from, till, days });
});

// динамика по дням ОТДЕЛЬНО для каждой анкеты (матрица анкета×день) — чтобы
// видеть эффект от изменения ставок/цены по конкретной анкете день в день,
// а не только суммарно по всему пулу (см. /timeseries выше)
app.get('/api/ad-numbers/daily-breakdown', auth.requireAdmin, (req, res) => {
  let from, till;
  if (req.query.date_from && req.query.date_till) {
    from = req.query.date_from;
    till = req.query.date_till;
  } else {
    const period = ['week', 'month'].includes(req.query.period) ? req.query.period : 'week';
    ({ from, till } = periodBounds(period, getTzOffset()));
  }
  const numbers = db.prepare('SELECT * FROM ad_phone_numbers ORDER BY label, phone').all();
  const rows = db.prepare(`
    SELECT an.id AS ad_id, substr(c.started_at,1,10) AS day, COUNT(*) AS calls,
      COUNT(DISTINCT CASE WHEN c.guest_status = 'came' THEN COALESCE(cb.id, c.id) END) AS came
    FROM ad_phone_numbers an
    JOIN calls c ON c.dialed_number = an.phone AND c.started_at >= ? AND c.started_at <= ?
    LEFT JOIN calls cb ON cb.id = c.callback_call_id
    GROUP BY an.id, day
  `).all(from, till);

  const days = [];
  const cur = new Date(from.slice(0, 10) + 'T00:00:00Z');
  const end = new Date(till.slice(0, 10) + 'T00:00:00Z');
  while (cur <= end) { days.push(cur.toISOString().slice(0, 10)); cur.setUTCDate(cur.getUTCDate() + 1); }

  const countsByKey = new Map(rows.map(r => [`${r.ad_id}|${r.day}`, r.calls]));
  const cameByKey = new Map(rows.map(r => [`${r.ad_id}|${r.day}`, r.came]));
  const table = numbers.map(n => ({
    id: n.id, label: n.label, phone: n.phone, note: n.note,
    counts: days.map(d => countsByKey.get(`${n.id}|${d}`) || 0),
    came: days.map(d => cameByKey.get(`${n.id}|${d}`) || 0)
  }));
  res.json({ from, till, days, rows: table });
});

// ================= АДМИНИСТРАТОРЫ =================
app.get('/api/admins', (req, res) => {
  let salonId = req.query.salon_id ? Number(req.query.salon_id) : null;
  if (req.user.role !== 'admin') {
    const admin = adminForUser(req.user.id);
    if (!admin || !admin.salon_id) return res.json([]);
    salonId = admin.salon_id;
  }
  const status = req.query.status;
  const conditions = [];
  const params = [];
  if (salonId) { conditions.push('a.salon_id = ?'); params.push(salonId); }
  if (status) { conditions.push('a.status = ?'); params.push(status); }
  const where = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';
  const rows = db.prepare(`
    SELECT a.*, s.name AS salon_name, u.username AS login_username,
      (SELECT GROUP_CONCAT(DISTINCT sal.name) FROM calls c JOIN salons sal ON sal.id = c.salon_id WHERE c.matched_admin_id = a.id) AS worked_salons
    FROM admins a LEFT JOIN salons s ON s.id = a.salon_id
    LEFT JOIN users u ON u.id = a.user_id
    ${where} ORDER BY a.status DESC, a.name
  `).all(...params);
  res.json(rows);
});

// администратор — общая метка по имени на всю сеть (не привязан к объекту:
// один человек может выходить на смену в разных салонах). salon_id — только
// необязательный "домашний" объект для входа на страницу «Гости».
app.post('/api/admins', auth.requireAdmin, (req, res) => {
  const { salon_id, name } = req.body || {};
  if (!name || !name.trim()) return res.status(400).json({ error: 'Укажите имя администратора' });
  const info = db.prepare(`INSERT INTO admins (salon_id, name, status) VALUES (?, ?, 'confirmed')`).run(salon_id || null, name.trim());
  res.json(db.prepare('SELECT * FROM admins WHERE id = ?').get(info.lastInsertRowid));
});

app.put('/api/admins/:id', auth.requireAdmin, (req, res) => {
  const admin = db.prepare('SELECT * FROM admins WHERE id = ?').get(req.params.id);
  if (!admin) return res.status(404).json({ error: 'Администратор не найден' });
  const body = req.body || {};
  const salonId = 'salon_id' in body ? (body.salon_id || null) : admin.salon_id;
  db.prepare('UPDATE admins SET name=?, callout_phone=?, salon_id=? WHERE id=?')
    .run(body.name ?? admin.name, body.callout_phone ?? admin.callout_phone, salonId, admin.id);
  res.json(db.prepare('SELECT * FROM admins WHERE id = ?').get(admin.id));
});

app.post('/api/admins/:id/confirm', auth.requireAdmin, (req, res) => {
  db.prepare(`UPDATE admins SET status = 'confirmed' WHERE id = ?`).run(req.params.id);
  res.json({ ok: true });
});

// отклонить неподтверждённого (ИИ ошибся/выдумал имя) — карточка удаляется.
// Сами звонки НЕ удаляются: у них внешний ключ ON DELETE SET NULL, поэтому
// пропадает только привязка. Чтобы контекст не терялся совсем, распознанное
// имя перед удалением остаётся в звонке как detected_admin_name.
// Если это живой человек (например, мастер) — не удалять, а сделать мастером:
// POST /api/admins/:id/role { role: 'master' }.
app.delete('/api/admins/:id', auth.requireAdmin, (req, res) => {
  const admin = db.prepare('SELECT * FROM admins WHERE id = ?').get(req.params.id);
  if (!admin) return res.status(404).json({ error: 'Администратор не найден' });
  const callsCount = db.prepare('SELECT COUNT(*) AS c FROM calls WHERE matched_admin_id = ?').get(admin.id).c;
  const keepName = db.transaction(() => {
    db.prepare(`UPDATE calls SET detected_admin_name = COALESCE(NULLIF(detected_admin_name, ''), ?) WHERE matched_admin_id = ?`)
      .run(admin.name, admin.id);
    db.prepare('DELETE FROM admins WHERE id = ?').run(admin.id);
  });
  keepName();
  res.json({ ok: true, calls_kept: callsCount });
});

// роль карточки: администратор или мастер. Мастер — тот, кто иногда берёт
// трубку вместо администратора: звонки к нему привязаны и не теряются, но
// в Quality Score, рейтинг администраторов и отчёты по администраторам не идут.
app.post('/api/admins/:id/role', auth.requireAdmin, (req, res) => {
  const admin = db.prepare('SELECT * FROM admins WHERE id = ?').get(req.params.id);
  if (!admin) return res.status(404).json({ error: 'Администратор не найден' });
  const role = req.body && req.body.role === 'master' ? 'master' : 'admin';
  // мастер — это живой человек из справочника, значит имя уже опознано
  db.prepare(`UPDATE admins SET role = ?, status = 'confirmed' WHERE id = ?`).run(role, admin.id);
  res.json(db.prepare('SELECT * FROM admins WHERE id = ?').get(admin.id));
});

// объединить дубликат (например, ИИ один раз распознал "Оксана", другой раз
// "Роксана" из-за качества записи, и завёл два разных справочных имени) —
// все звонки дубликата переезжают на основную запись, дубликат удаляется
app.post('/api/admins/:id/merge-into/:targetId', auth.requireAdmin, (req, res) => {
  const source = db.prepare('SELECT * FROM admins WHERE id = ?').get(req.params.id);
  const target = db.prepare('SELECT * FROM admins WHERE id = ?').get(req.params.targetId);
  if (!source || !target) return res.status(404).json({ error: 'Администратор не найден' });
  if (source.id === target.id) return res.status(400).json({ error: 'Нельзя объединить администратора с самим собой' });
  if (source.user_id && target.user_id) {
    return res.status(400).json({ error: 'У обоих есть логин на страницу «Гости» — сначала отзовите один из них вручную' });
  }
  const merge = db.transaction(() => {
    db.prepare('UPDATE calls SET matched_admin_id = ? WHERE matched_admin_id = ?').run(target.id, source.id);
    if (source.user_id && !target.user_id) {
      db.prepare('UPDATE admins SET user_id = ? WHERE id = ?').run(source.user_id, target.id);
    }
    db.prepare('DELETE FROM admins WHERE id = ?').run(source.id);
  });
  merge();
  res.json({ ok: true });
});

// выдать/отозвать доступ к странице «Гости»
app.put('/api/admins/:id/login', auth.requireAdmin, (req, res) => {
  const admin = db.prepare('SELECT * FROM admins WHERE id = ?').get(req.params.id);
  if (!admin) return res.status(404).json({ error: 'Администратор не найден' });
  const { username, password } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: 'Укажите логин и пароль' });

  if (admin.user_id) {
    db.prepare('UPDATE users SET username=?, password_hash=? WHERE id=?')
      .run(username.trim(), bcrypt.hashSync(password, 10), admin.user_id);
  } else {
    const exists = db.prepare('SELECT 1 FROM users WHERE username = ?').get(username);
    if (exists) return res.status(400).json({ error: 'Такой логин уже занят' });
    const info = db.prepare(`INSERT INTO users (username, password_hash, full_name, role) VALUES (?, ?, ?, 'staff')`)
      .run(username.trim(), bcrypt.hashSync(password, 10), admin.name);
    db.prepare('UPDATE admins SET user_id = ? WHERE id = ?').run(info.lastInsertRowid, admin.id);
  }
  res.json({ ok: true });
});

app.delete('/api/admins/:id/login', auth.requireAdmin, (req, res) => {
  const admin = db.prepare('SELECT * FROM admins WHERE id = ?').get(req.params.id);
  if (!admin || !admin.user_id) return res.status(404).json({ error: 'Доступа нет' });
  db.prepare('UPDATE users SET active = 0 WHERE id = ?').run(admin.user_id);
  db.prepare('UPDATE admins SET user_id = NULL WHERE id = ?').run(admin.id);
  res.json({ ok: true });
});

// ================= ЧЕК-ЛИСТЫ =================
app.get('/api/checklist', (req, res) => {
  const salonId = req.query.salon_id ? Number(req.query.salon_id) : null;
  if (salonId) {
    if (!canAccessSalon(req.user, salonId)) return res.status(403).json({ error: 'Нет доступа к объекту' });
    const salon = db.prepare('SELECT * FROM salons WHERE id = ?').get(salonId);
    return res.json(getEffectiveChecklist(salon));
  }
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Укажите salon_id' });
  const template = ['sauna', 'anketa'].includes(req.query.template) ? req.query.template : 'salon';
  const items = db.prepare('SELECT * FROM checklist_items WHERE template = ? AND salon_id IS NULL ORDER BY position, id').all(template);
  res.json(items);
});

app.post('/api/checklist', auth.requireAdmin, (req, res) => {
  const { text, template, salon_id, position, weight, critical, salary_penalty_allowed, partial_coefficient, not_applicable_hint } = req.body || {};
  if (!text) return res.status(400).json({ error: 'Текст пункта обязателен' });
  if (!salon_id && !['salon', 'sauna', 'anketa'].includes(template)) {
    return res.status(400).json({ error: 'Укажите template (salon/sauna/anketa) для общего пункта или salon_id для пункта объекта' });
  }
  const info = db.prepare(`
    INSERT INTO checklist_items (template, salon_id, text, position, weight, critical, salary_penalty_allowed, partial_coefficient, not_applicable_hint)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    salon_id ? null : template, salon_id || null, text.trim(), position || 0,
    weight || 1, critical ? 1 : 0, salary_penalty_allowed === false ? 0 : 1,
    partial_coefficient ?? 0.5, (not_applicable_hint || '').trim() || null
  );
  res.json(db.prepare('SELECT * FROM checklist_items WHERE id = ?').get(info.lastInsertRowid));
});

app.put('/api/checklist/:id', auth.requireAdmin, (req, res) => {
  const item = db.prepare('SELECT * FROM checklist_items WHERE id = ?').get(req.params.id);
  if (!item) return res.status(404).json({ error: 'Пункт не найден' });
  const b = req.body || {};
  db.prepare(`
    UPDATE checklist_items SET
      text=?, position=?, active=?, weight=?, critical=?, salary_penalty_allowed=?,
      partial_coefficient=?, not_applicable_hint=?
    WHERE id=?
  `).run(
    b.text ?? item.text, b.position ?? item.position, b.active === undefined ? item.active : (b.active ? 1 : 0),
    b.weight ?? item.weight, b.critical === undefined ? item.critical : (b.critical ? 1 : 0),
    b.salary_penalty_allowed === undefined ? item.salary_penalty_allowed : (b.salary_penalty_allowed ? 1 : 0),
    b.partial_coefficient ?? item.partial_coefficient,
    'not_applicable_hint' in b ? ((b.not_applicable_hint || '').trim() || null) : item.not_applicable_hint,
    item.id
  );
  res.json(db.prepare('SELECT * FROM checklist_items WHERE id = ?').get(item.id));
});

app.delete('/api/checklist/:id', auth.requireAdmin, (req, res) => {
  db.prepare('DELETE FROM checklist_items WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

app.post('/api/checklist/:id/override', auth.requireAdmin, (req, res) => {
  const itemId = Number(req.params.id);
  const { salon_id, disabled } = req.body || {};
  if (!salon_id) return res.status(400).json({ error: 'salon_id обязателен' });
  if (disabled) {
    db.prepare('INSERT OR REPLACE INTO checklist_overrides (salon_id, item_id, disabled) VALUES (?, ?, 1)').run(salon_id, itemId);
  } else {
    db.prepare('DELETE FROM checklist_overrides WHERE salon_id = ? AND item_id = ?').run(salon_id, itemId);
  }
  res.json({ ok: true });
});

// ================= ЗВОНКИ =================
app.get('/api/calls', (req, res) => {
  const conditions = [];
  const params = [];

  if (req.user.role !== 'admin') {
    const admin = adminForUser(req.user.id);
    if (!admin) return res.json([]);
    conditions.push('c.salon_id = ?'); params.push(admin.salon_id);
  } else if (req.query.salon_id) {
    conditions.push('c.salon_id = ?'); params.push(Number(req.query.salon_id));
  }

  if (req.query.admin_id) { conditions.push('c.matched_admin_id = ?'); params.push(Number(req.query.admin_id)); }
  if (req.query.outcome) { conditions.push('c.outcome = ?'); params.push(req.query.outcome); }
  if (req.query.direction) { conditions.push('c.direction = ?'); params.push(req.query.direction); }
  if (req.query.status) { conditions.push('c.status = ?'); params.push(req.query.status); }
  if (req.query.missed === '1') { conditions.push(`c.direction = 'in' AND c.is_answered = 0`); }
  if (req.query.callback_status) { conditions.push('c.callback_status = ?'); params.push(req.query.callback_status); }
  if (req.query.date_from) { conditions.push('c.started_at >= ?'); params.push(req.query.date_from); }
  if (req.query.date_to) { conditions.push('c.started_at <= ?'); params.push(req.query.date_to); }
  // фильтр по отметке «гость дошёл»: came | no_show | none (ещё не отмечено).
  // Нужен контролёру, чтобы разбирать очередь звонков, а не искать их вручную.
  if (req.query.guest_status === 'came' || req.query.guest_status === 'no_show') {
    conditions.push('c.guest_status = ?'); params.push(req.query.guest_status);
  } else if (req.query.guest_status === 'none') {
    conditions.push("c.guest_status IS NULL AND c.direction = 'in'");
  }

  // Лимит строк. По умолчанию 500 (как и раньше), но за выбранный в «Все
  // звонки» период список нужно видеть целиком — клиент просит больше.
  const limit = Math.min(Math.max(Number(req.query.limit) || 500, 1), 5000);

  // порядок выдачи: desc — сначала новые (по умолчанию), asc — сначала старые
  // (переключатель в списке звонков). Вторичный ключ id — чтобы при одинаковом
  // времени звонки не «прыгали» между перерисовками.
  const order = req.query.order === 'asc' ? 'ASC' : 'DESC';

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const rows = db.prepare(`
    SELECT c.*, s.name AS salon_name, a.name AS matched_admin_name, cl.name AS client_name,
      EXISTS(SELECT 1 FROM ad_phone_numbers an WHERE an.phone = c.dialed_number) AS is_ad_call,
      cb.salon_id AS callback_salon_id, cbs.name AS callback_salon_name, fs.name AS forwarded_from_name,
      gmu.full_name AS guest_marked_by_name
    FROM calls c
    JOIN salons s ON s.id = c.salon_id
    LEFT JOIN admins a ON a.id = c.matched_admin_id
    LEFT JOIN clients cl ON cl.id = c.client_id
    LEFT JOIN calls cb ON cb.id = c.callback_call_id
    LEFT JOIN salons cbs ON cbs.id = cb.salon_id
    LEFT JOIN salons fs ON fs.id = c.forwarded_from_salon_id
    LEFT JOIN users gmu ON gmu.id = c.guest_marked_by
    ${where}
    ORDER BY c.started_at ${order}, c.id ${order}
    LIMIT ${limit}
  `).all(...params);

  res.json(rows.map(formatCall));
});

app.get('/api/calls/:id', (req, res) => {
  const call = db.prepare(`
    SELECT c.*, s.name AS salon_name, s.type AS salon_type, a.name AS matched_admin_name, cl.name AS client_name, cl.phone AS client_phone_norm,
      EXISTS(SELECT 1 FROM ad_phone_numbers an WHERE an.phone = c.dialed_number) AS is_ad_call,
      fs.name AS forwarded_from_name, gmu.full_name AS guest_marked_by_name
    FROM calls c JOIN salons s ON s.id = c.salon_id
    LEFT JOIN salons fs ON fs.id = c.forwarded_from_salon_id
    LEFT JOIN admins a ON a.id = c.matched_admin_id
    LEFT JOIN clients cl ON cl.id = c.client_id
    LEFT JOIN users gmu ON gmu.id = c.guest_marked_by
    WHERE c.id = ?
  `).get(req.params.id);
  if (!call) return res.status(404).json({ error: 'Звонок не найден' });
  if (!canAccessSalon(req.user, call.salon_id)) return res.status(403).json({ error: 'Нет доступа' });
  res.json(formatCall(call));
});

app.post('/api/calls/:id/reprocess', (req, res) => {
  const call = db.prepare('SELECT * FROM calls WHERE id = ?').get(req.params.id);
  if (!call) return res.status(404).json({ error: 'Звонок не найден' });
  if (!canAccessSalon(req.user, call.salon_id)) return res.status(403).json({ error: 'Нет доступа' });
  db.prepare(`UPDATE calls SET status='new', error_message=NULL WHERE id=?`).run(call.id);
  const { processCall } = require('./ai-processing');
  processCall(call.id).catch(err => console.error('[reprocess]', err));
  res.json({ ok: true });
});

// ручная коррекция администратора в карточке звонка (ИИ мог ошибиться)
app.put('/api/calls/:id/admin', (req, res) => {
  const call = db.prepare('SELECT * FROM calls WHERE id = ?').get(req.params.id);
  if (!call) return res.status(404).json({ error: 'Звонок не найден' });
  if (!canAccessSalon(req.user, call.salon_id)) return res.status(403).json({ error: 'Нет доступа' });
  const { admin_id } = req.body || {};
  db.prepare('UPDATE calls SET matched_admin_id = ? WHERE id = ?').run(admin_id || null, call.id);
  res.json({ ok: true });
});

// отметка «гость дошёл» из карточки звонка: владелец слушает разговор и
// подтверждает реальный визит. Это единственный источник правды о том, что
// звонок принёс гостя — в отличие от outcome='booking', который означает лишь
// «ИИ услышал про запись».
// status: 'came' | 'no_show' | null (снять отметку).
// Кнопка одна («гость дошёл»), но состояние можно сменить/сбросить — на случай
// случайного нажатия.
app.put('/api/calls/:id/guest', auth.requireAdmin, (req, res) => {
  const call = db.prepare('SELECT * FROM calls WHERE id = ?').get(req.params.id);
  if (!call) return res.status(404).json({ error: 'Звонок не найден' });
  const raw = (req.body || {}).status;
  const status = raw === 'came' || raw === 'no_show' ? raw : null;

  const apply = db.transaction(() => {
    db.prepare(`UPDATE calls SET guest_status = ?, guest_marked_at = CASE WHEN ? IS NULL THEN NULL ELSE datetime('now') END,
      guest_marked_by = CASE WHEN ? IS NULL THEN NULL ELSE ? END WHERE id = ?`)
      .run(status, status, status, req.user.id, call.id);

    // Гость один, даже если звонок был пропущен и ему перезвонили: отметку можно
    // поставить и на пропущенном, и на перезвоне. Чтобы в разделе «Гости» не
    // появился дубль, визит всегда привязываем к «корневому» звонку цепочки и
    // проверяем всю цепочку, а не только текущий звонок.
    const rootId = call.callback_call_id || call.id;
    const chainIds = db.prepare(`SELECT id FROM calls WHERE id = ? OR id = ? OR callback_call_id = ?`)
      .all(call.id, rootId, rootId).map(r => r.id);
    const chainPlaceholders = chainIds.map(() => '?').join(',');

    if (status === 'came') {
      const existing = db.prepare(`SELECT id FROM visits WHERE call_id IN (${chainPlaceholders})`).get(...chainIds);
      if (!existing && call.client_id) {
        const booking = db.prepare('SELECT id FROM bookings WHERE call_id IN (' + chainPlaceholders + ') ORDER BY id DESC').get(...chainIds);
        db.prepare(`
          INSERT INTO visits (client_id, salon_id, booking_id, call_id, visited_date, arrived, source, created_by)
          VALUES (?, ?, ?, ?, ?, 1, 'call', ?)
        `).run(call.client_id, call.salon_id, booking ? booking.id : null, rootId,
          (call.started_at || '').slice(0, 10) || new Date().toISOString().slice(0, 10), req.user.id);
      }
    } else {
      // снимаем визит, только если в цепочке больше не осталось ни одного
      // звонка с отметкой «дошёл» — иначе гость пропадёт из «Гостей»,
      // хотя в статистике он всё ещё считается дошедшим
      const stillCame = db.prepare(`SELECT 1 FROM calls WHERE id IN (${chainPlaceholders}) AND id <> ? AND guest_status = 'came'`)
        .get(...chainIds, call.id);
      if (!stillCame) db.prepare(`DELETE FROM visits WHERE call_id IN (${chainPlaceholders})`).run(...chainIds);
    }
  });
  apply();

  res.json(db.prepare('SELECT id, guest_status, guest_marked_at FROM calls WHERE id = ?').get(call.id));
});

// ================= ДАШБОРД =================
app.get('/api/dashboard', auth.requireAdmin, (req, res) => {
  const missedNoCallback = db.prepare(`
    SELECT c.*, s.name AS salon_name, fs.name AS forwarded_from_name FROM calls c JOIN salons s ON s.id = c.salon_id
    LEFT JOIN salons fs ON fs.id = c.forwarded_from_salon_id
    WHERE c.direction = 'in' AND c.is_answered = 0 AND c.callback_status = 'none'
    ORDER BY c.started_at DESC LIMIT 50
  `).all();

  // срочное к разбору — звонки с найденными критическими ошибками за последние 14 дней
  const criticalCalls = db.prepare(`
    SELECT c.*, s.name AS salon_name, a.name AS matched_admin_name
    FROM calls c JOIN salons s ON s.id = c.salon_id
    LEFT JOIN admins a ON a.id = c.matched_admin_id
    WHERE c.critical_errors IS NOT NULL AND c.started_at >= datetime('now', '-14 days')
    ORDER BY c.started_at DESC LIMIT 50
  `).all();

  // администратор больше не привязан к объекту — для контекста показываем
  // объект звонка, на котором ИИ впервые его обнаружил
  const unconfirmedAdmins = db.prepare(`
    SELECT a.*,
      (SELECT sal.name FROM calls c JOIN salons sal ON sal.id = c.salon_id
       WHERE c.matched_admin_id = a.id ORDER BY c.started_at ASC LIMIT 1) AS salon_name
    FROM admins a
    WHERE a.status = 'unconfirmed' ORDER BY a.created_at DESC
  `).all();

  const today = new Date().toISOString().slice(0, 10);
  const salons = db.prepare('SELECT * FROM salons WHERE active = 1').all();
  const unclosedDays = [];
  for (const s of salons) {
    const closed = db.prepare('SELECT 1 FROM day_closures WHERE salon_id = ? AND closed_date = ?').get(s.id, today);
    if (closed) continue;
    const unmarked = db.prepare(`
      SELECT COUNT(*) AS c FROM bookings
      WHERE salon_id = ? AND scheduled_date = ? AND status = 'upcoming'
    `).get(s.id, today).c;
    if (unmarked > 0) unclosedDays.push({ salon_id: s.id, salon_name: s.name, date: today, unmarked_count: unmarked });
  }

  // показатели по администраторам за последние 30 дней — только звонки, у
  // которых вообще есть применимые пункты чек-листа (checklist_total > 0), и не
  // звонки на анкетный/рекламный номер (см. ad_phone_numbers) — те оценены по
  // отдельному чек-листу "Анкета" и не должны портить/улучшать общий балл.
  // Считаем и мастеров: у них своя оценка нужна для карточки/истории, просто в
  // рейтинг администраторов они не попадают (фильтр ниже, в JS-выборке).
  const adminStats = db.prepare(`
    SELECT a.id, a.name, a.role, COUNT(c.id) AS calls_count,
      AVG(c.checklist_score * 1.0 / c.checklist_total) AS avg_pct,
      SUM(CASE WHEN c.critical_errors IS NOT NULL THEN 1 ELSE 0 END) AS critical_count
    FROM admins a JOIN calls c ON c.matched_admin_id = a.id
    WHERE c.status = 'done' AND c.checklist_total > 0 AND c.started_at >= datetime('now', '-30 days')
      AND NOT EXISTS (SELECT 1 FROM ad_phone_numbers an WHERE an.phone = c.dialed_number)
    GROUP BY a.id
    ORDER BY avg_pct DESC
  `).all();
  // рейтинг администраторов — без мастеров: у мастера другая роль, его звонки
  // не должны влиять на сравнение администраторов между собой
  const adminRanking = adminStats.filter(r => r.role !== 'master');

  res.json({
    missed_no_callback: missedNoCallback.map(formatCall), unconfirmed_admins: unconfirmedAdmins,
    unclosed_days: unclosedDays, admin_ranking: adminRanking, admin_stats: adminStats,
    critical_calls: criticalCalls.map(formatCall)
  });
});

// calls.started_at хранится в часовом поясе аккаунта UIS (см. telephony.js) —
// границы периода считаем в той же системе координат, сдвигая реальное
// "сейчас" на тот же офсет, а не полагаясь на UTC-функции SQLite.
function periodBounds(period, offsetHours) {
  const localNow = new Date(Date.now() + offsetHours * 3600000);
  const toStr = d => d.toISOString().slice(0, 19).replace('T', ' ');
  let fromDate;
  if (period === 'week') fromDate = new Date(localNow.getTime() - 7 * 24 * 3600000);
  else if (period === 'month') fromDate = new Date(localNow.getTime() - 30 * 24 * 3600000);
  else fromDate = new Date(Date.UTC(localNow.getUTCFullYear(), localNow.getUTCMonth(), localNow.getUTCDate()));
  return { from: toStr(fromDate), till: toStr(localNow) };
}

function getTzOffset() {
  return db.prepare('SELECT uis_timezone_offset_hours FROM telephony_settings WHERE id = 1').get().uis_timezone_offset_hours;
}

// период today/week/month либо произвольные даты date_from/date_till (ГГГГ-ММ-ДД)
function dashboardRange(query, defaultPeriod) {
  const dateRe = /^\d{4}-\d{2}-\d{2}$/;
  if (dateRe.test(query.date_from || '') && dateRe.test(query.date_till || '')) {
    return { period: 'custom', from: query.date_from + ' 00:00:00', till: query.date_till + ' 23:59:59' };
  }
  const period = ['today', 'week', 'month'].includes(query.period) ? query.period : defaultPeriod;
  return { period, ...periodBounds(period, getTzOffset()) };
}

// звонки / пропущено / перезвонили по каждому объекту за период — для графиков дашборда
// Сколько гостей реально дошло — по отметке «гость дошёл» в карточке звонка.
// Считаем и входящие, и перезвоны: гость мог не дозвониться, ему перезвонили,
// и он пришёл — это тоже результат, он тоже должен попасть в статистику.
// Отметка может стоять на любом звонке цепочки перезвона, поэтому считаем по
// «корневому» звонку (COALESCE(cb.id, c.id)) — один гость не посчитается дважды.
// adsOnly — только звонки на номера из пула анкет (Настройки → «Номера и анкеты»).
function countGuestsCame(salonId, from, till, adsOnly) {
  const adsCond = adsOnly
    ? `AND EXISTS (SELECT 1 FROM ad_phone_numbers an WHERE an.phone = c.dialed_number)`
    : '';
  return db.prepare(`
    SELECT COUNT(DISTINCT COALESCE(cb.id, c.id)) AS c
    FROM calls c
    LEFT JOIN calls cb ON cb.id = c.callback_call_id
    WHERE c.salon_id = ? AND c.started_at >= ? AND c.started_at <= ?
      AND c.guest_status = 'came' ${adsCond}
  `).get(salonId, from, till).c;
}

app.get('/api/dashboard/salon-stats', auth.requireAdmin, (req, res) => {
  const { period, from, till } = dashboardRange(req.query, 'today');
  const salons = db.prepare('SELECT * FROM salons WHERE active = 1').all();
  const stats = salons.map(s => {
    // только входящие звонки гостей — исходящие (в т.ч. перезвоны) сюда не входят
    const calls = db.prepare(`SELECT COUNT(*) AS c FROM calls WHERE salon_id=? AND direction='in' AND started_at>=? AND started_at<=?`).get(s.id, from, till).c;
    const answered = db.prepare(`SELECT COUNT(*) AS c FROM calls WHERE salon_id=? AND direction='in' AND is_answered=1 AND started_at>=? AND started_at<=?`).get(s.id, from, till).c;
    const missed = db.prepare(`SELECT COUNT(*) AS c FROM calls WHERE salon_id=? AND direction='in' AND is_answered=0 AND started_at>=? AND started_at<=?`).get(s.id, from, till).c;
    const calledBack = db.prepare(`SELECT COUNT(*) AS c FROM calls WHERE salon_id=? AND direction='in' AND is_answered=0 AND callback_status IN ('on_time','late') AND started_at>=? AND started_at<=?`).get(s.id, from, till).c;
    // откуда входящие: на номер из пула анкет/рекламы или напрямую на номера салона
    const fromAds = db.prepare(`
      SELECT COUNT(*) AS c, SUM(CASE WHEN is_answered=0 THEN 1 ELSE 0 END) AS missed FROM calls c
      WHERE salon_id=? AND direction='in' AND started_at>=? AND started_at<=?
        AND EXISTS (SELECT 1 FROM ad_phone_numbers an WHERE an.phone = c.dialed_number)
    `).get(s.id, from, till);
    // гости, которые реально дошли (отметка владельца в карточке звонка).
    // Считаем вместе с перезвонами: гость мог не дозвониться, ему перезвонили,
    // и он пришёл — это тоже результат. Один гость = один визит, поэтому
    // считаем DISTINCT по «корневому» звонку цепочки перезвона, чтобы отметка
    // и на пропущенном, и на перезвоне не задвоила гостя.
    const guestsCame = countGuestsCame(s.id, from, till);
    const guestsCameAds = countGuestsCame(s.id, from, till, true);
    return { salon_id: s.id, salon_name: s.name, calls, answered, missed, called_back: calledBack,
      from_ads: fromAds.c, from_ads_missed: fromAds.missed || 0,
      guests_came: guestsCame, guests_came_from_ads: guestsCameAds };
  });
  res.json({ period, from, till, stats });
});

// рейтинг номеров объектов по количеству звонков за период
app.get('/api/dashboard/number-ranking', auth.requireAdmin, (req, res) => {
  const period = ['today', 'week', 'month'].includes(req.query.period) ? req.query.period : 'today';
  const { from, till } = periodBounds(period, getTzOffset());
  const ranking = db.prepare(`
    SELECT c.dialed_number AS phone, s.name AS salon_name, COUNT(*) AS calls
    FROM calls c JOIN salons s ON s.id = c.salon_id
    WHERE c.dialed_number IS NOT NULL AND c.started_at >= ? AND c.started_at <= ?
    GROUP BY c.dialed_number, s.id
    ORDER BY calls DESC
    LIMIT 20
  `).all(from, till);
  res.json({ period, from, till, ranking });
});

// динамика звонков по дням за период — для линейного графика на дашборде
app.get('/api/dashboard/calls-timeseries', auth.requireAdmin, (req, res) => {
  const { period, from, till } = dashboardRange(req.query, 'week');
  const rows = db.prepare(`
    SELECT substr(started_at,1,10) AS day,
      SUM(CASE WHEN direction='in' THEN 1 ELSE 0 END) AS calls,
      SUM(CASE WHEN direction='in' AND is_answered=0 THEN 1 ELSE 0 END) AS missed,
      SUM(CASE WHEN direction='in' AND is_answered=0 AND callback_status IN ('on_time','late') THEN 1 ELSE 0 END) AS called_back
    FROM calls WHERE started_at >= ? AND started_at <= ?
    GROUP BY day
  `).all(from, till);
  const byDay = new Map(rows.map(r => [r.day, r]));

  // заполняем пропущенные дни нулями, чтобы график не "перепрыгивал"
  const days = [];
  const cur = new Date(from.slice(0, 10) + 'T00:00:00Z');
  const end = new Date(till.slice(0, 10) + 'T00:00:00Z');
  while (cur <= end) {
    const key = cur.toISOString().slice(0, 10);
    const r = byDay.get(key);
    days.push({ day: key, calls: r ? r.calls : 0, missed: r ? r.missed : 0, called_back: r ? r.called_back : 0 });
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  res.json({ period, from, till, days });
});

// ================= КЛИЕНТЫ =================
app.get('/api/clients', auth.requireAdmin, (req, res) => {
  const q = req.query.q ? `%${req.query.q}%` : null;
  const rows = db.prepare(`
    SELECT cl.*,
      (SELECT COUNT(*) FROM bookings b WHERE b.client_id = cl.id) AS bookings_count,
      (SELECT COUNT(*) FROM visits v WHERE v.client_id = cl.id AND v.arrived = 1) AS visits_count,
      (SELECT MAX(started_at) FROM calls c WHERE c.client_id = cl.id) AS last_call_at
    FROM clients cl
    ${q ? 'WHERE cl.phone LIKE ? OR cl.name LIKE ?' : ''}
    ORDER BY last_call_at DESC
    LIMIT 500
  `).all(...(q ? [q, q] : []));
  res.json(rows.map(r => ({ ...r, status: clientStatus(r) })));
});

function clientStatus(row) {
  const visits = row.visits_count || 0;
  const lastCallDays = row.last_call_at ? (Date.now() - new Date(row.last_call_at).getTime()) / 86400000 : null;
  if (visits === 0 && !row.bookings_count) return 'Новый';
  if (lastCallDays !== null && lastCallDays > 60) return 'Спящий';
  if (visits >= 3) return 'Постоянный';
  return 'Повторный';
}

app.get('/api/clients/rating', auth.requireAdmin, (req, res) => {
  const type = req.query.type === 'sleeping' ? 'sleeping' : 'top';
  if (type === 'top') {
    const rows = db.prepare(`
      SELECT cl.*, COUNT(v.id) AS visits_count
      FROM clients cl JOIN visits v ON v.client_id = cl.id AND v.arrived = 1
      GROUP BY cl.id ORDER BY visits_count DESC LIMIT 30
    `).all();
    return res.json(rows);
  }
  const rows = db.prepare(`
    SELECT cl.*, MAX(v.visited_date) AS last_visit
    FROM clients cl JOIN visits v ON v.client_id = cl.id AND v.arrived = 1
    GROUP BY cl.id
    HAVING julianday('now') - julianday(last_visit) > 60
    ORDER BY last_visit ASC LIMIT 30
  `).all();
  res.json(rows);
});

app.get('/api/clients/:id', auth.requireAdmin, (req, res) => {
  const client = db.prepare('SELECT * FROM clients WHERE id = ?').get(req.params.id);
  if (!client) return res.status(404).json({ error: 'Клиент не найден' });
  const calls = db.prepare(`
    SELECT c.*, s.name AS salon_name FROM calls c JOIN salons s ON s.id = c.salon_id
    WHERE c.client_id = ? ORDER BY c.started_at DESC
  `).all(client.id).map(formatCall);
  const bookings = db.prepare(`
    SELECT b.*, s.name AS salon_name FROM bookings b JOIN salons s ON s.id = b.salon_id
    WHERE b.client_id = ? ORDER BY b.scheduled_at DESC
  `).all(client.id);
  const visits = db.prepare(`
    SELECT v.*, s.name AS salon_name FROM visits v JOIN salons s ON s.id = v.salon_id
    WHERE v.client_id = ? ORDER BY v.visited_date DESC
  `).all(client.id);
  res.json({ ...client, calls, bookings, visits });
});

// ================= ГОСТИ (страница администратора объекта) =================
function resolveGuestSalonId(req) {
  if (req.user.role === 'admin') return req.query.salon_id ? Number(req.query.salon_id) : null;
  const admin = adminForUser(req.user.id);
  return admin ? admin.salon_id : null;
}

app.get('/api/guest/bookings', (req, res) => {
  const salonId = resolveGuestSalonId(req);
  if (!salonId) return res.status(400).json({ error: 'Не определён объект' });
  if (!canAccessSalon(req.user, salonId)) return res.status(403).json({ error: 'Нет доступа' });

  const range = req.query.range || 'today';
  const today = new Date().toISOString().slice(0, 10);
  const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  let condition = 'b.scheduled_date = ?';
  let params = [salonId, today];
  if (range === 'tomorrow') params = [salonId, tomorrow];
  if (range === 'upcoming') { condition = 'b.scheduled_date > ?'; params = [salonId, today]; }

  const rows = db.prepare(`
    SELECT b.*, cl.name AS client_name, cl.phone AS client_phone
    FROM bookings b JOIN clients cl ON cl.id = b.client_id
    WHERE b.salon_id = ? AND ${condition}
    ORDER BY b.scheduled_at ASC
  `).all(...params);
  res.json(rows);
});

app.post('/api/guest/bookings/:id/mark', (req, res) => {
  const booking = db.prepare('SELECT * FROM bookings WHERE id = ?').get(req.params.id);
  if (!booking) return res.status(404).json({ error: 'Запись не найдена' });
  if (!canAccessSalon(req.user, booking.salon_id)) return res.status(403).json({ error: 'Нет доступа' });

  const arrived = !!req.body?.arrived;
  db.prepare('UPDATE bookings SET status = ? WHERE id = ?').run(arrived ? 'arrived' : 'no_show', booking.id);

  const today = new Date().toISOString().slice(0, 10);
  const existing = db.prepare('SELECT id FROM visits WHERE booking_id = ?').get(booking.id);
  if (existing) {
    db.prepare('UPDATE visits SET arrived = ? WHERE id = ?').run(arrived ? 1 : 0, existing.id);
  } else {
    db.prepare(`
      INSERT INTO visits (client_id, salon_id, booking_id, visited_date, arrived, source, created_by)
      VALUES (?, ?, ?, ?, ?, 'booking', ?)
    `).run(booking.client_id, booking.salon_id, booking.id, today, arrived ? 1 : 0, req.user.id);
  }
  res.json({ ok: true });
});

// визит без звонка/записи — гость с улицы или постоянный клиент, который не звонит
app.post('/api/guest/visits', (req, res) => {
  const salonId = resolveGuestSalonId(req);
  if (!salonId) return res.status(400).json({ error: 'Не определён объект' });
  if (!canAccessSalon(req.user, salonId)) return res.status(403).json({ error: 'Нет доступа' });

  const { phone, name } = req.body || {};
  if (!phone) return res.status(400).json({ error: 'Укажите телефон гостя' });
  const clientId = findOrCreateClient(phone, name);
  const today = new Date().toISOString().slice(0, 10);
  db.prepare(`
    INSERT INTO visits (client_id, salon_id, visited_date, arrived, source, created_by)
    VALUES (?, ?, ?, 1, 'walkin', ?)
  `).run(clientId, salonId, today, req.user.id);
  res.json({ ok: true });
});

app.post('/api/guest/close-day', (req, res) => {
  const salonId = resolveGuestSalonId(req);
  if (!salonId) return res.status(400).json({ error: 'Не определён объект' });
  if (!canAccessSalon(req.user, salonId)) return res.status(403).json({ error: 'Нет доступа' });
  const today = new Date().toISOString().slice(0, 10);
  db.prepare('INSERT OR REPLACE INTO day_closures (salon_id, closed_date, closed_by) VALUES (?, ?, ?)').run(salonId, today, req.user.id);
  res.json({ ok: true });
});

app.get('/api/guest/day-status', (req, res) => {
  const salonId = resolveGuestSalonId(req);
  if (!salonId) return res.status(400).json({ error: 'Не определён объект' });
  if (!canAccessSalon(req.user, salonId)) return res.status(403).json({ error: 'Нет доступа' });
  const today = new Date().toISOString().slice(0, 10);
  const closed = !!db.prepare('SELECT 1 FROM day_closures WHERE salon_id = ? AND closed_date = ?').get(salonId, today);
  res.json({ closed, date: today });
});

// ================= НАСТРОЙКИ ИИ =================
app.get('/api/settings/ai', auth.requireAdmin, (req, res) => {
  const s = db.prepare('SELECT * FROM ai_settings WHERE id = 1').get();
  res.json({ ...s, openai_api_key: s.openai_api_key ? '••••••••' + s.openai_api_key.slice(-4) : null });
});

app.put('/api/settings/ai', auth.requireAdmin, (req, res) => {
  const s = db.prepare('SELECT * FROM ai_settings WHERE id = 1').get();
  const { openai_api_key, company_context, transcribe_model, analysis_model, rub_per_usd } = req.body || {};
  db.prepare(`UPDATE ai_settings SET openai_api_key=?, company_context=?, transcribe_model=?, analysis_model=?, rub_per_usd=? WHERE id=1`)
    .run(
      openai_api_key && !openai_api_key.startsWith('••••') ? openai_api_key : s.openai_api_key,
      company_context ?? s.company_context, transcribe_model || s.transcribe_model,
      analysis_model || s.analysis_model, rub_per_usd || s.rub_per_usd
    );
  res.json({ ok: true });
});

app.get('/api/settings/ai/usage', auth.requireAdmin, (req, res) => {
  const today = db.prepare(`SELECT COALESCE(SUM(cost_usd),0) AS usd FROM ai_usage WHERE date(created_at) = date('now')`).get();
  const total = db.prepare(`SELECT COALESCE(SUM(cost_usd),0) AS usd FROM ai_usage`).get();
  const rate = db.prepare('SELECT rub_per_usd FROM ai_settings WHERE id=1').get().rub_per_usd;
  res.json({ today_usd: today.usd, today_rub: today.usd * rate, total_usd: total.usd, total_rub: total.usd * rate });
});

// ================= НАСТРОЙКИ ТЕЛЕФОНИИ =================
app.get('/api/settings/telephony', auth.requireAdmin, (req, res) => {
  const s = db.prepare('SELECT * FROM telephony_settings WHERE id = 1').get();
  res.json({ ...s, uis_api_key: s.uis_api_key ? '••••••••' + s.uis_api_key.slice(-4) : null });
});

app.put('/api/settings/telephony', auth.requireAdmin, (req, res) => {
  const s = db.prepare('SELECT * FROM telephony_settings WHERE id = 1').get();
  const { uis_login, uis_api_key, poll_interval_sec, callback_window_min, uis_timezone_offset_hours, enabled } = req.body || {};
  db.prepare(`UPDATE telephony_settings SET uis_login=?, uis_api_key=?, poll_interval_sec=?, callback_window_min=?, uis_timezone_offset_hours=?, enabled=? WHERE id=1`)
    .run(
      uis_login ?? s.uis_login,
      uis_api_key && !uis_api_key.startsWith('••••') ? uis_api_key : s.uis_api_key,
      poll_interval_sec || s.poll_interval_sec,
      callback_window_min || s.callback_window_min,
      uis_timezone_offset_hours === undefined ? s.uis_timezone_offset_hours : uis_timezone_offset_hours,
      enabled === undefined ? s.enabled : (enabled ? 1 : 0)
    );
  res.json({ ok: true });
});

// ручная дозагрузка звонков за произвольный период (например, если обычный опрос
// не работал какое-то время и часть звонков не попала в скользящее окно)
app.post('/api/settings/telephony/backfill', auth.requireAdmin, (req, res) => {
  const { date_from, date_till } = req.body || {};
  if (!date_from || !date_till) return res.status(400).json({ error: 'Укажите date_from и date_till' });
  require('./telephony').backfill(date_from, date_till)
    .then(result => res.json(result))
    .catch(err => res.status(500).json({ error: err.message }));
});

// Ручная дозагрузка из CSV-выгрузки отчёта UIS ("Звонки") — когда сам API
// недоступен (например, упёрлись в дневной лимит запросов), а звонки в
// файле за нужный период уже есть. Та же логика резолюции салона и защита
// от дублей, что и у обычного опроса — см. csv-import.js.
const csvUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });
app.post('/api/settings/telephony/import-csv', auth.requireAdmin, csvUpload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Файл не получен' });
  try {
    const result = require('./csv-import').importUisCsv(req.file.buffer.toString('utf8'), { dryRun: req.query.dry_run === '1' });
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ================= КЛИК-ЗВОНОК (отложено, но код доступен) =================
app.get('/api/settings/call-out', auth.requireAdmin, (req, res) => {
  res.json(db.prepare('SELECT * FROM call_out_settings WHERE id = 1').get());
});

app.put('/api/settings/call-out', auth.requireAdmin, (req, res) => {
  const s = db.prepare('SELECT * FROM call_out_settings WHERE id = 1').get();
  const { outbound_virtual_number, enabled } = req.body || {};
  db.prepare('UPDATE call_out_settings SET outbound_virtual_number=?, enabled=? WHERE id=1')
    .run(outbound_virtual_number ?? s.outbound_virtual_number, enabled === undefined ? s.enabled : (enabled ? 1 : 0));
  res.json({ ok: true });
});

app.post('/api/call-out/start', (req, res) => {
  const { salon_id, target_phone } = req.body || {};
  if (!salon_id || !target_phone) return res.status(400).json({ error: 'salon_id и target_phone обязательны' });
  if (!canAccessSalon(req.user, salon_id)) return res.status(403).json({ error: 'Нет доступа к объекту' });
  const { startClickToCall } = require('./call-out');
  startClickToCall({ userId: req.user.id, salonId: salon_id, targetPhone: target_phone })
    .then(result => res.json(result))
    .catch(err => res.status(500).json({ error: err.message }));
});

// ================= ОТЧЁТЫ =================
const reports = require('./reports');
app.get('/api/reports/admin/:id', auth.requireAdmin, (req, res) => {
  // период: ?period=week|month либо ?date_from=ГГГГ-ММ-ДД&date_till=ГГГГ-ММ-ДД
  reports.renderAdminReport(Number(req.params.id), req.query)
    .then(html => res.send(html)).catch(err => res.status(500).send('Ошибка отчёта: ' + err.message));
});
// анкетные звонки по салонам: /api/reports/ad-calls?salon_id=3&date_from=...&date_till=...
// без salon_id — по всей сети
app.get('/api/reports/ad-calls', auth.requireAdmin, (req, res) => {
  const salonId = req.query.salon_id ? Number(req.query.salon_id) : null;
  reports.renderAdCallsReport(salonId, req.query)
    .then(html => res.send(html)).catch(err => res.status(500).send('Ошибка отчёта: ' + err.message));
});
app.get('/api/reports/salon/:id', (req, res) => {
  const salonId = Number(req.params.id);
  if (!canAccessSalon(req.user, salonId)) return res.status(403).json({ error: 'Нет доступа к объекту' });
  reports.renderSalonReport(salonId, req.query.period || 'week')
    .then(html => res.send(html)).catch(err => res.status(500).send('Ошибка отчёта: ' + err.message));
});
app.get('/api/reports/network', auth.requireAdmin, (req, res) => {
  reports.renderNetworkReport(req.query.period || 'week')
    .then(html => res.send(html)).catch(err => res.status(500).send('Ошибка отчёта: ' + err.message));
});
app.get('/api/reports/clients', auth.requireAdmin, (req, res) => {
  reports.renderClientsReport(req.query.period || 'week')
    .then(html => res.send(html)).catch(err => res.status(500).send('Ошибка отчёта: ' + err.message));
});
app.get('/api/reports/ad-numbers', auth.requireAdmin, (req, res) => {
  reports.renderAdNumbersReport(req.query.period || 'week')
    .then(html => res.send(html)).catch(err => res.status(500).send('Ошибка отчёта: ' + err.message));
});

// ================= ЭКСПОРТ В EXCEL =================
app.get('/api/export/calls.xlsx', auth.requireAdmin, (req, res) => {
  const rows = db.prepare(`
    SELECT c.started_at AS "Дата", s.name AS "Объект", c.direction AS "Направление",
      c.caller_phone AS "Телефон", cl.name AS "Клиент", a.name AS "Администратор",
      c.duration_sec AS "Длительность,с", c.status AS "Статус", c.outcome AS "Исход",
      c.checklist_score AS "Чек-лист (баллы)", c.checklist_total AS "Чек-лист (всего)",
      c.callback_status AS "Перезвон"
    FROM calls c JOIN salons s ON s.id = c.salon_id
    LEFT JOIN admins a ON a.id = c.matched_admin_id
    LEFT JOIN clients cl ON cl.id = c.client_id
    ORDER BY c.started_at DESC
  `).all();
  sendXlsx(res, rows, 'Звонки', 'calls.xlsx');
});

app.get('/api/export/clients.xlsx', auth.requireAdmin, (req, res) => {
  const rows = db.prepare(`
    SELECT cl.phone AS "Телефон", cl.name AS "Имя",
      (SELECT COUNT(*) FROM bookings b WHERE b.client_id = cl.id) AS "Записей",
      (SELECT COUNT(*) FROM visits v WHERE v.client_id = cl.id AND v.arrived = 1) AS "Визитов",
      (SELECT MAX(started_at) FROM calls c WHERE c.client_id = cl.id) AS "Последний звонок"
    FROM clients cl ORDER BY cl.updated_at DESC
  `).all();
  sendXlsx(res, rows, 'Клиенты', 'clients.xlsx');
});

function sendXlsx(res, rows, sheetName, filename) {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.json_to_sheet(rows);
  XLSX.utils.book_append_sheet(wb, ws, sheetName);
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.send(buf);
}

app.listen(PORT, () => {
  console.log(`[server] CRM сети массажных салонов запущена на порту ${PORT}`);
  require('./telephony').startPolling();
  adTrends.startWeeklyInsights();
  require('./positions').startSync();
  require('./fuckwell/util').syncKnownNumbers();
  require('./fuckwell/webhook').relinkAllCalls();
  const fwPending = require('./fuckwell/ai').rescanPending();
  if (fwPending) console.log(`[fuckwell] дообработка ИИ-анализов после запуска: ${fwPending}`);
});
