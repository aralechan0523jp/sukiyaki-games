'use strict';
/* サボらんシェア家計簿
   記録は Supabase（タイマーとは別プロジェクト）で世帯共有。
   名前だけで開始（匿名サインイン）、招待リンクで参加。人数上限なし。
   カテゴリ・プリセット・トークンは各自の端末保存。 */
const SUPABASE_URL = 'https://jkwxyzhjbehvtaugzmaj.supabase.co';
const SUPABASE_KEY = 'sb_publishable_P6I_Ez8NhomaJJkxoJ9Dgg_FbJwbGpV';
const sb = window.supabase ? window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY) : null;
let myUserId = null;
let household = null; // { id, inviteCode }
let members = []; // [{ userId, name, isMe }]
const memberNames = () => members.length ? members.map((m) => m.name) : [settings.myName];
const memberByName = (name) => members.find((m) => m.name === name) || null;

const $ = (id) => document.getElementById(id);
const yen = (n) => '¥' + Math.abs(n).toLocaleString('ja-JP');

const DEFAULT_CATEGORIES = {
  out: [
    { name: '食費', icon: '🍚', color: '#f48fb1' },
    { name: '日用品', icon: '🧻', color: '#90caf9' },
    { name: '外食', icon: '🍜', color: '#a5d6a7' },
    { name: '交通費', icon: '🚃', color: '#b0bec5' },
    { name: '娯楽', icon: '🎮', color: '#e6cf7a' },
    { name: '光熱費', icon: '💡', color: '#ffcc80' },
    { name: '家賃', icon: '🏠', color: '#ce93d8' },
    { name: 'その他', icon: '✨', color: '#c5cbe8' },
  ],
  in: [
    { name: '給料', icon: '💰', color: '#90caf9' },
    { name: 'ボーナス', icon: '🎁', color: '#a5d6a7' },
    { name: 'その他', icon: '✨', color: '#c5cbe8' },
  ],
};
const CAT_COLORS = ['#f48fb1', '#90caf9', '#a5d6a7', '#ffcc80', '#ce93d8', '#80cbc4', '#e6cf7a', '#b0bec5'];
const CAT_NAME_MAX = 8;
const PRESET_NAME_MAX = 8;
const THEME_COLORS = [
  { theme: '#ec7fa8', text: '#c2437a', pale: '#fde7ef', paleDark: '#4a2b3a' },
  { theme: '#64b5f6', text: '#1565c0', pale: '#e3f2fd', paleDark: '#1d3448' },
  { theme: '#81c784', text: '#2e7d32', pale: '#e8f5e9', paleDark: '#22382a' },
  { theme: '#ffb74d', text: '#e65100', pale: '#fff3e0', paleDark: '#45301c' },
  { theme: '#ba68c8', text: '#7b1fa2', pale: '#f3e5f5', paleDark: '#382440' },
  { theme: '#4db6ac', text: '#00695c', pale: '#e0f2f1', paleDark: '#1c3532' },
];
const DEFAULT_PRESETS = [
  { icon: '🛒', name: 'スーパー', amount: 5000, type: 'out', category: '食費' },
  { icon: '🏪', name: 'コンビニ', amount: 800, type: 'out', category: '食費' },
  { icon: '🚃', name: '電車', amount: 640, type: 'out', category: '交通費' },
];

/* ---------- 保存 ---------- */
const store = {
  get(key, fallback) {
    try {
      const v = localStorage.getItem('kakeibo-' + key);
      return v === null ? fallback : JSON.parse(v);
    } catch (e) { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem('kakeibo-' + key, JSON.stringify(value)); } catch (e) { /* 保存できなくても画面は続ける */ }
  },
};

let settings = Object.assign(
  { myName: 'おぢ', partnerName: 'そばちゃん', themeIndex: 0, dark: false },
  store.get('settings', {})
);
let entries = store.get('entries', null);
let presets = store.get('presets', null) || JSON.parse(JSON.stringify(DEFAULT_PRESETS));

function sanitizeCategories(raw) {
  const result = {};
  for (const type of ['out', 'in']) {
    const list = raw && Array.isArray(raw[type]) ? raw[type] : null;
    const seen = new Set();
    const cleaned = [];
    if (list) {
      for (const c of list) {
        if (!c || typeof c.name !== 'string') continue;
        const name = c.name.trim();
        if (!name || seen.has(name)) continue;
        seen.add(name);
        cleaned.push({
          name,
          icon: typeof c.icon === 'string' && c.icon.trim() ? firstGrapheme(c.icon.trim()) : '✨',
          color: typeof c.color === 'string' && c.color ? c.color : CAT_COLORS[cleaned.length % CAT_COLORS.length],
        });
      }
    }
    result[type] = cleaned.length ? cleaned : JSON.parse(JSON.stringify(DEFAULT_CATEGORIES[type]));
  }
  return result;
}
let categories = sanitizeCategories(store.get('categories', null));

function saveSettings() { store.set('settings', settings); }
function saveEntries() { store.set('entries', entries); }
function savePresets() { store.set('presets', presets); }
function saveCategories() { store.set('categories', categories); }

const catIcon = (type, name) => {
  const c = (categories[type] || []).find((x) => x.name === name);
  return c ? c.icon : '✨';
};
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (ch) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
const charCount = (s) => [...s].length;
function firstGrapheme(s) {
  if (typeof Intl !== 'undefined' && Intl.Segmenter) {
    const seg = new Intl.Segmenter('ja', { granularity: 'grapheme' });
    for (const part of seg.segment(s)) return part.segment;
    return s;
  }
  return [...s][0] || s;
}

/* ---------- サンプルデータ ---------- */
function sampleEntries() {
  const me = settings.myName, pa = settings.partnerName;
  const rows = [
    // 2026年9〜11月（統計グラフ用）
    ['2026-09-20', 'in', 280000, '給料', me, ''],
    ['2026-09-25', 'out', 55000, '家賃', me, ''],
    ['2026-09-12', 'out', 42000, '食費', pa, 'まとめ買い'],
    ['2026-10-20', 'in', 280000, '給料', me, ''],
    ['2026-10-25', 'out', 55000, '家賃', me, ''],
    ['2026-10-08', 'out', 68000, '食費', pa, ''],
    ['2026-10-18', 'out', 24000, '娯楽', me, '旅行'],
    ['2026-11-20', 'in', 280000, '給料', me, ''],
    ['2026-11-25', 'out', 55000, '家賃', me, ''],
    ['2026-11-06', 'out', 58000, '食費', pa, ''],
    ['2026-11-15', 'out', 21000, '光熱費', me, ''],
    // 2026年12月
    ['2026-12-01', 'out', 12000, '日用品', pa, '洗剤とか'],
    ['2026-12-03', 'out', 3200, '食費', pa, 'スーパー'],
    ['2026-12-05', 'out', 5800, '外食', me, '焼肉'],
    ['2026-12-07', 'out', 2100, '交通費', me, ''],
    ['2026-12-10', 'out', 45000, '家賃', me, '12月分'],
    ['2026-12-12', 'out', 6800, '食費', pa, 'スーパー'],
    ['2026-12-14', 'out', 3900, '娯楽', pa, '映画'],
    ['2026-12-15', 'in', 40000, 'ボーナス', pa, ''],
    ['2026-12-18', 'out', 5200, '食費', pa, 'スーパー'],
    ['2026-12-20', 'in', 280000, '給料', me, ''],
    ['2026-12-21', 'out', 3600, '外食', me, 'ラーメン'],
    ['2026-12-22', 'out', 8900, '光熱費', me, '電気代'],
    ['2026-12-23', 'out', 4280, '食費', pa, 'スーパー'],
    ['2026-12-23', 'out', 640, '交通費', me, '電車'],
  ];
  return rows.map((r, i) => ({
    id: 'sample-' + i, date: r[0], type: r[1], amount: r[2],
    category: r[3], who: r[4], memo: r[5], createdBy: r[4], sample: true,
  }));
}
if (!entries) entries = [];
let plans = store.get('plans', []);
const savePlans = () => store.set('plans', plans);

/* ---------- 日付 ---------- */
const pad2 = (n) => String(n).padStart(2, '0');
const dateKey = (y, m, d) => y + '-' + pad2(m + 1) + '-' + pad2(d);
const today = new Date();
const todayKey = dateKey(today.getFullYear(), today.getMonth(), today.getDate());
const WEEKDAYS = ['日', '月', '火', '水', '木', '金', '土'];
function formatDate(key) {
  const [y, m, d] = key.split('-').map(Number);
  return m + '月' + d + '日（' + WEEKDAYS[new Date(y, m - 1, d).getDay()] + '）';
}

let viewYear = today.getFullYear();
let viewMonth = today.getMonth();
let selectedDate = todayKey;
let historyFilter = '全員';
let historyQuery = '';

const monthEntries = (y, m) => {
  const prefix = y + '-' + pad2(m + 1) + '-';
  return entries.filter((e) => e.date.startsWith(prefix));
};
function totals(list) {
  let inn = 0, out = 0;
  for (const e of list) {
    if (e.date > todayKey) continue; // 未来の金額は予定として集計に入れない
    if (e.type === 'in') inn += e.amount; else out += e.amount;
  }
  return { inn, out, rest: inn - out };
}

/* ---------- 共通UI ---------- */
let toastTimer = null;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), 2200);
}
let dialogResolve = null;
function confirmDialog(message, okLabel, cancelLabel) {
  $('dialog-message').textContent = message;
  $('dialog-ok').textContent = okLabel || 'OK';
  $('dialog-cancel').textContent = cancelLabel || 'やめる';
  $('dialog-cancel').classList.toggle('hidden', cancelLabel === null);
  $('dialog-backdrop').classList.remove('hidden');
  return new Promise((resolve) => { dialogResolve = resolve; });
}
function closeDialog(result) {
  $('dialog-backdrop').classList.add('hidden');
  if (dialogResolve) { dialogResolve(result); dialogResolve = null; }
}
$('dialog-ok').addEventListener('click', () => closeDialog(true));
$('dialog-cancel').addEventListener('click', () => closeDialog(false));

function entryRow(e) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'entry-row';
  btn.innerHTML =
    '<span class="entry-main"><span class="entry-title"></span>' +
    '<span class="entry-sub"></span></span>' +
    '<span class="entry-amount ' + e.type + '">' +
    (e.amount === 0 ? '' : e.type === 'in' ? '+' : '−') + yen(e.amount) + '</span>';
  const whoText = e.who + (e.createdBy && e.createdBy !== e.who ? '（入れた人: ' + e.createdBy + '）' : '');
  if (e.memo) {
    btn.querySelector('.entry-title').textContent = catIcon(e.type, e.category) + ' ' + e.memo;
    btn.querySelector('.entry-sub').textContent = ' ' + whoText;
  } else {
    // メモが無い記録はアイコン＋払った人のみ（カテゴリ名は出さない）
    btn.querySelector('.entry-title').textContent = catIcon(e.type, e.category) + ' ' + whoText;
    btn.querySelector('.entry-sub').remove();
  }
  btn.addEventListener('click', () => openSheet(e));
  return btn;
}
function renderEntryList(container, list) {
  container.innerHTML = '';
  if (!list.length) {
    container.innerHTML = '<div class="empty-note">記録はないよ</div>';
    return;
  }
  for (const e of list) container.appendChild(entryRow(e));
}

/* ---------- カレンダー ---------- */
function renderCalendar() {
  const list = monthEntries(viewYear, viewMonth);
  const t = totals(list);
  $('sum-in-label').textContent = (viewMonth + 1) + '月 収入';
  $('sum-in').textContent = yen(t.inn);
  $('sum-out').textContent = yen(t.out);
  $('sum-rest').textContent = (t.rest < 0 ? '−' : '') + yen(t.rest);
  $('cal-title').textContent = viewYear + '年' + (viewMonth + 1) + '月';

  const byDay = {};
  for (const e of list) {
    const d = Number(e.date.slice(8, 10));
    byDay[d] = byDay[d] || { inn: 0, out: 0 };
    if (e.type === 'in') byDay[d].inn += e.amount; else byDay[d].out += e.amount;
  }
  const firstDow = new Date(viewYear, viewMonth, 1).getDay();
  const daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate();
  const grid = $('cal-grid');
  grid.innerHTML = '';
  for (let i = 0; i < firstDow; i++) grid.appendChild(document.createElement('div'));
  for (let d = 1; d <= daysInMonth; d++) {
    const key = dateKey(viewYear, viewMonth, d);
    const dow = new Date(viewYear, viewMonth, d).getDay();
    const cell = document.createElement('div');
    cell.className = 'cal-cell' + (dow === 0 ? ' sun' : dow === 6 ? ' sat' : '') +
      (key === todayKey ? ' today' : '') + (key === selectedDate ? ' selected' : '') + (key > todayKey ? ' future' : '');
    let html = '<div class="d">' + d + '</div>';
    const day = byDay[d];
    if (day && day.inn === day.out) {
      // 0円だけの日・差し引き0の日は「0」とだけ表示
      html += '<div class="cal-amt">0</div>';
    } else {
      if (day && day.inn) html += '<div class="cal-amt in">+' + day.inn.toLocaleString('ja-JP') + '</div>';
      if (day && day.out) html += '<div class="cal-amt out">−' + day.out.toLocaleString('ja-JP') + '</div>';
      if (!day) html += '<div class="cal-amt">&nbsp;</div>';
    }
    const dayPlans = plans.filter((pl) => pl.date === key);
    if (dayPlans.length) {
      html += '<div class="plan-dots">' + dayPlans.slice(0, 3).map(() => '<span class="plan-dot"></span>').join('') + '</div>';
    }
    cell.innerHTML = html;
    cell.addEventListener('click', () => { selectedDate = key; renderCalendar(); });
    grid.appendChild(cell);
  }
  $('day-title').textContent = formatDate(selectedDate) + (selectedDate === todayKey ? '（今日）' : '');
  renderDayList();
}
$('cal-prev').addEventListener('click', () => {
  viewMonth--; if (viewMonth < 0) { viewMonth = 11; viewYear--; }
  renderCalendar();
});
$('cal-next').addEventListener('click', () => {
  viewMonth++; if (viewMonth > 11) { viewMonth = 0; viewYear++; }
  renderCalendar();
});

function planRow(pl) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'entry-row';
  btn.innerHTML = '<span class="entry-main"><span class="tag plan">予定</span>' +
    '<span class="entry-title"></span></span>';
  btn.querySelector('.entry-title').textContent =
    (pl.time ? pl.time + '  ' : '') + pl.title + (pl.who ? '（' + pl.who + '）' : '');
  btn.addEventListener('click', () => openSheet(entries.find((e) => e.id === pl.entryId) || null, pl));
  return btn;
}
function renderDayList() {
  const container = $('day-list');
  container.innerHTML = '';
  const dayPlans = plans.filter((pl) => pl.date === selectedDate)
    .sort((a, b) => (a.time || '99:99') < (b.time || '99:99') ? -1 : 1);
  const dayEntries = entries.filter((e) => e.date === selectedDate)
    .sort((a, b) => (a.id < b.id ? 1 : -1));
  if (!dayPlans.length && !dayEntries.length) {
    container.innerHTML = '<div class="empty-note">予定も記録もないよ</div>';
    return;
  }
  for (const pl of dayPlans) container.appendChild(planRow(pl));
  for (const e of dayEntries) {
    const row = entryRow(e);
    const tag = document.createElement('span');
    tag.className = 'tag record';
    tag.textContent = '記録';
    row.querySelector('.entry-main').prepend(tag);
    container.appendChild(row);
  }
}
let planState = { id: null };
function openPlanSheet(plan) {
  planState = { id: plan ? plan.id : null };
  $('plan-sheet-title').textContent = plan ? '予定を編集' : '＋ 予定を入れる';
  $('plan-title').value = plan ? plan.title : '';
  $('plan-time').value = plan ? (plan.time || '') : '';
  $('btn-plan-delete').classList.toggle('hidden', !plan);
  $('plan-backdrop').classList.remove('hidden');
  $('plan-sheet').classList.remove('hidden');
}
function closePlanSheet() {
  $('plan-backdrop').classList.add('hidden');
  $('plan-sheet').classList.add('hidden');
}
$('plan-backdrop').addEventListener('click', closePlanSheet);
$('btn-plan-close').addEventListener('click', closePlanSheet);
$('btn-plan-save').addEventListener('click', async () => {
  const title = $('plan-title').value.trim();
  if (!title) { toast('予定を入れてね'); return; }
  const time = $('plan-time').value || '';
  if (sb && household) {
    const row = { household_id: household.id, plan_date: selectedDate, plan_time: time || null, title, created_by_name: settings.myName };
    let error;
    if (planState.id) ({ error } = await sb.from('plans').update(row).eq('id', planState.id));
    else ({ error } = await sb.from('plans').insert(Object.assign(row, { created_by: myUserId })));
    if (error) { toast('保存できなかった。通信を確認してね'); return; }
    await loadPlans();
    toast(planState.id ? '直したよ' : '予定を入れたよ');
  } else if (planState.id) {
    const pl = plans.find((x) => x.id === planState.id);
    if (pl) Object.assign(pl, { title, time });
    toast('直したよ');
    savePlans();
  } else {
    plans.push({ id: 'p' + Date.now().toString(36), date: selectedDate, time, title, who: settings.myName });
    toast('予定を入れたよ');
    savePlans();
  }
  closePlanSheet();
  renderCalendar();
});
$('btn-plan-delete').addEventListener('click', async () => {
  const ok = await confirmDialog('この予定を削除する？', '削除する');
  if (!ok) return;
  if (sb && household) {
    const { error } = await sb.from('plans').delete().eq('id', planState.id);
    if (error) { toast('削除できなかった。通信を確認してね'); return; }
    await loadPlans();
  } else {
    plans = plans.filter((x) => x.id !== planState.id);
    savePlans();
  }
  closePlanSheet();
  renderCalendar();
  toast('削除したよ');
});

/* 通知設定（試作: 端末保存のみ） */
const noticeDefs = [
  ['planAdded', '予定が入ったら', '相手が予定を入れた時', true],
  ['planSoon', '予定の少し前', '開始の10分前', true],
  ['recordAdded', '記録したら', '相手がお金を記録した時', false],
  ['morning', '今日のまとめ', '朝に今日の予定をまとめて', false],
];
let noticeSettings = store.get('notice', {});
function renderNoticeSettings() {
  const box = $('notice-settings');
  if (!box) return;
  box.innerHTML = '';
  for (const [key, label, sub, def] of noticeDefs) {
    const on = noticeSettings[key] === undefined ? def : noticeSettings[key];
    const row = document.createElement('div');
    row.className = 'notice-row';
    row.innerHTML = '<div><div></div><div class="sub"></div></div>';
    row.children[0].children[0].textContent = label;
    row.children[0].children[1].textContent = sub;
    const sw = document.createElement('button');
    sw.type = 'button';
    sw.className = 'switch' + (on ? ' on' : '');
    sw.setAttribute('aria-label', label);
    sw.addEventListener('click', () => {
      noticeSettings[key] = !on;
      store.set('notice', noticeSettings);
      renderNoticeSettings();
    });
    row.appendChild(sw);
    box.appendChild(row);
  }
  const onLabels = noticeDefs
    .filter(([key, , , def]) => noticeSettings[key] === undefined ? def : noticeSettings[key])
    .map(([, label]) => label.replace('が入ったら', '').replace('したら', ''));
  const note = $('notice-note');
  if (note) note.textContent = (onLabels.length ? onLabels.join('・') : 'オフ') + ' ›';
}

/* ---------- 履歴 ---------- */
function renderHistory() {
  const filters = $('history-filters');
  filters.innerHTML = '';
  for (const name of ['全員', ...memberNames()]) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'chip' + (historyFilter === name ? ' active' : '');
    chip.textContent = name;
    chip.addEventListener('click', () => { historyFilter = name; renderHistory(); });
    filters.appendChild(chip);
  }
  const q = historyQuery.trim();
  const list = entries
    .filter((e) => historyFilter === '全員' || e.who === historyFilter)
    .filter((e) => !q || e.category.includes(q) || (e.memo || '').includes(q))
    .sort((a, b) => (a.date === b.date ? (a.id < b.id ? 1 : -1) : (a.date < b.date ? 1 : -1)));
  const container = $('history-list');
  container.innerHTML = '';
  if (!list.length) {
    container.innerHTML = '<div class="card empty-note">記録はないよ</div>';
    return;
  }
  let currentDate = null;
  let card = null;
  for (const e of list) {
    if (e.date !== currentDate) {
      currentDate = e.date;
      const head = document.createElement('div');
      head.className = 'history-date';
      head.textContent = formatDate(e.date);
      container.appendChild(head);
      card = document.createElement('div');
      card.className = 'card list-card';
      container.appendChild(card);
    }
    card.appendChild(entryRow(e));
  }
}
$('history-search').addEventListener('input', (ev) => {
  historyQuery = ev.target.value;
  renderHistory();
});

/* ---------- 統計 ---------- */
function renderStats() {
  const list = monthEntries(viewYear, viewMonth);
  const prev = new Date(viewYear, viewMonth - 1, 1);
  const prevOut = totals(monthEntries(prev.getFullYear(), prev.getMonth())).out;
  const t = totals(list);
  $('stats-cat-title').textContent = (viewMonth + 1) + '月の支出';
  if (prevOut > 0) {
    const diff = Math.round((t.out - prevOut) / prevOut * 100);
    $('stats-compare').textContent = '先月比 ' + (diff > 0 ? '+' : '') + diff + '%';
  } else {
    $('stats-compare').textContent = '';
  }
  const byCat = {};
  for (const e of list) if (e.type === 'out') byCat[e.category] = (byCat[e.category] || 0) + e.amount;
  const knownNames = new Set(categories.out.map((c) => c.name));
  const rows = categories.out
    .map((c) => ({ ...c, amount: byCat[c.name] || 0 }))
    // 削除済みカテゴリの記録も集計に含める
    .concat(Object.keys(byCat)
      .filter((name) => !knownNames.has(name))
      .map((name) => ({ name, icon: '✨', color: '#b0bec5', amount: byCat[name] })))
    .filter((r) => r.amount > 0)
    .sort((a, b) => b.amount - a.amount);
  const catsEl = $('stats-cats');
  if (!rows.length) {
    catsEl.innerHTML = '<div class="empty-note">この月の支出はないよ</div>';
  } else {
    const max = rows[0].amount;
    catsEl.innerHTML = rows.map((r) =>
      '<div class="bar-row"><div class="bar-head"><span>' + escapeHtml(r.icon) + ' ' + escapeHtml(r.name) + '</span>' +
      '<b>' + yen(r.amount) + '</b></div>' +
      '<div class="bar-track"><div class="bar-fill" style="width:' +
      Math.round(r.amount / max * 100) + '%;background:' + r.color + '"></div></div></div>'
    ).join('');
  }

  // 月ごとの収支（表示月を含む直近4か月）
  const months = [];
  for (let i = 3; i >= 0; i--) {
    const d = new Date(viewYear, viewMonth - i, 1);
    months.push({ y: d.getFullYear(), m: d.getMonth(), t: totals(monthEntries(d.getFullYear(), d.getMonth())) });
  }
  const maxVal = Math.max(1, ...months.flatMap((x) => [x.t.inn, x.t.out]));
  $('stats-months').innerHTML = months.map((x, i) =>
    '<div class="month-col' + (i === 3 ? ' current' : '') + '">' +
    '<div class="month-bars">' +
    '<div class="month-bar in" style="height:' + Math.round(x.t.inn / maxVal * 84) + 'px"></div>' +
    '<div class="month-bar out" style="height:' + Math.round(x.t.out / maxVal * 84) + 'px"></div>' +
    '</div><div class="month-label">' + (x.m + 1) + '月</div></div>'
  ).join('');

  // 払った割合（表示月の支出）
  $('stats-share-title').textContent = '払った割合（' + (viewMonth + 1) + '月）';
  const byWho = {};
  for (const e of list) {
    if (e.type !== 'out') continue;
    byWho[e.who] = (byWho[e.who] || 0) + e.amount;
  }
  const shareRows = Object.keys(byWho).sort((a, b) => byWho[b] - byWho[a]);
  const shareTotal = shareRows.reduce((sum, n) => sum + byWho[n], 0);
  const shareColors = ['var(--theme)', '#90caf9', '#a5d6a7', '#ffcc80', '#ce93d8', '#80cbc4'];
  $('stats-share').innerHTML = shareTotal
    ? '<div class="share-track">' + shareRows.map((n, i) =>
        '<div style="width:' + (byWho[n] / shareTotal * 100) + '%;background:' + shareColors[i % shareColors.length] + '"></div>').join('') +
      '</div><div class="share-labels">' + shareRows.map((n) =>
        '<span>' + escapeHtml(n) + ' ' + Math.round(byWho[n] / shareTotal * 100) + '%</span>').join('') + '</div>'
    : '<div class="empty-note">この月の支出はないよ</div>';

  renderRhythm();
}

/* サボリズム: 直近3か月（今日を含む90日）の曜日ごとの1日あたり平均支出 */
function renderRhythm() {
  const el = $('stats-rhythm');
  const sums = [0, 0, 0, 0, 0, 0, 0];
  const counts = [0, 0, 0, 0, 0, 0, 0];
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 89);
  for (let d = new Date(start); d <= today; d.setDate(d.getDate() + 1)) {
    counts[d.getDay()]++;
  }
  const startKey = dateKey(start.getFullYear(), start.getMonth(), start.getDate());
  for (const e of entries) {
    if (e.type !== 'out' || e.date < startKey || e.date > todayKey) continue;
    const [y, m, d] = e.date.split('-').map(Number);
    sums[new Date(y, m - 1, d).getDay()] += e.amount;
  }
  const avgs = sums.map((s, i) => counts[i] ? Math.round(s / counts[i]) : 0);
  const max = Math.max(...avgs);
  if (!max) {
    el.innerHTML = '<div class="empty-note">記録が増えると表示されるよ</div>';
    return;
  }
  const maxIdx = avgs.indexOf(max);
  const baseY = 131, topY = 48;
  const xs = avgs.map((_, i) => 25 + i * 45);
  const ys = avgs.map((v) => Math.round(baseY - (v / max) * (baseY - topY)));
  const points = xs.map((x, i) => x + ',' + ys[i]).join(' ');

  // 吹き出し: 本体は内側に収め、しっぽの先を最大の点に合わせる
  const bw = 104, bh = 26, by = 4;
  const bcx = Math.min(320 - bw / 2 - 4, Math.max(bw / 2 + 4, xs[maxIdx]));
  const bx = bcx - bw / 2;
  const tailBase = Math.min(bx + bw - 14, Math.max(bx + 14, xs[maxIdx]));
  const bubble =
    '<rect class="rhythm-bubble" x="' + bx + '" y="' + by + '" width="' + bw +
    '" height="' + bh + '" rx="' + (bh / 2) + '"/>' +
    '<polygon class="rhythm-bubble" points="' + (tailBase - 7) + ',' + (by + bh - 1) +
    ' ' + (tailBase + 7) + ',' + (by + bh - 1) +
    ' ' + xs[maxIdx] + ',' + (ys[maxIdx] - 6) + '"/>' +
    '<text class="rhythm-bubble-text" x="' + bcx + '" y="' + (by + 17) + '">🌵 ゆるみがち</text>';

  const dots = xs.map((x, i) =>
    '<circle class="rhythm-dot" cx="' + x + '" cy="' + ys[i] + '" r="' + (i === maxIdx ? 4 : 3.5) + '"/>'
  ).join('');
  const amounts = xs.map((x, i) => {
    const ly = ys[i] > 95 ? ys[i] - 9 : ys[i] + 17;
    return '<text class="rhythm-amount" x="' + x + '" y="' + ly + '">' + yen(avgs[i]) + '</text>';
  }).join('');
  const labels = WEEKDAYS.map((w, i) =>
    '<text class="rhythm-wd' + (i === 0 ? ' sun' : i === 6 ? ' sat' : '') +
    '" x="' + xs[i] + '" y="148">' + w + '</text>'
  ).join('');

  el.innerHTML =
    '<svg class="rhythm-chart" viewBox="0 0 320 156" role="img" aria-label="曜日ごとの1日あたり支出">' +
    bubble +
    '<line class="rhythm-axis" x1="10" y1="' + baseY + '" x2="310" y2="' + baseY + '"/>' +
    '<polyline class="rhythm-line" points="' + points + '"/>' +
    dots + amounts + labels + '</svg>';
}

/* ---------- 登録 ---------- */
function renderRegister() {
  const list = $('pair-list');
  list.innerHTML = '';
  const people = members.length
    ? members.map((m) => ({
        name: m.name,
        sub: m.isMe ? '自分' : 'メンバー',
        cls: m.isMe ? 'me' : 'partner',
        icon: m.isMe ? '🌵' : '🌸',
      }))
    : [{ name: settings.myName, sub: '自分', cls: 'me', icon: '🌵' }];
  for (const p of people) {
    const row = document.createElement('div');
    row.className = 'pair-row';
    row.innerHTML = '<div class="pair-avatar ' + p.cls + '">' + p.icon + '</div>' +
      '<div><div class="pair-name"></div><div class="pair-sub"></div></div>';
    row.querySelector('.pair-name').textContent = p.name;
    row.querySelector('.pair-sub').textContent = p.sub;
    list.appendChild(row);
  }
}
$('btn-invite-link').addEventListener('click', async () => {
  const url = location.origin + location.pathname + '?invite=' + (household ? household.inviteCode : '');
  try {
    if (navigator.share) { await navigator.share({ title: 'サボらん家計簿', text: '一緒に家計簿つけよう', url }); return; }
    throw new Error('no share');
  } catch (e) {
    try { await navigator.clipboard.writeText(url); toast('招待リンクをコピーしたよ'); }
    catch (e2) { toast('招待リンク: ' + url); }
  }
});
$('btn-invite-code').addEventListener('click', () => {
  const code = $('invite-code');
  const showing = !code.classList.contains('hidden');
  code.textContent = household ? household.inviteCode : '';
  code.classList.toggle('hidden', showing);
  $('btn-invite-code').textContent = showing ? '招待コードを表示' : '招待コードを隠す';
});

/* ---------- 入力シート ---------- */
let sheetState = null; // { id|null, date, type, category, who, presetIndex }

function openSheet(entry, plan) {
  const linkedPlan = plan || (entry ? plans.find((pl) => pl.entryId === entry.id) : null);
  sheetState = entry
    ? { id: entry.id, planId: linkedPlan ? linkedPlan.id : null, date: entry.date, type: entry.type, category: entry.category, who: entry.who, presetIndex: -1 }
    : { id: null, planId: linkedPlan ? linkedPlan.id : null, date: linkedPlan ? linkedPlan.date : selectedDate, type: 'out', category: categories.out[0].name, who: settings.myName, presetIndex: -1 };
  $('sheet-title').textContent = (entry || linkedPlan) ? '編集する' : '＋ 入れる';
  $('amount-input').value = entry ? String(entry.amount) : '';
  $('memo-input').value = entry ? (entry.memo || '') : (linkedPlan ? linkedPlan.title : '');
  $('time-input').value = linkedPlan ? (linkedPlan.time || '') : '';
  $('btn-delete').classList.toggle('hidden', !(entry || linkedPlan));
  renderSheet();
  $('sheet').classList.remove('hidden');
  $('sheet-backdrop').classList.remove('hidden');
}
function closeSheet() {
  $('cat-sheet').classList.add('hidden');
  $('cat-sheet-backdrop').classList.add('hidden');
  $('sheet').classList.add('hidden');
  $('sheet-backdrop').classList.add('hidden');
  sheetState = null;
}
$('btn-add').addEventListener('click', () => openSheet(null));
$('btn-sheet-close').addEventListener('click', closeSheet);
$('sheet-backdrop').addEventListener('click', closeSheet);

function sheetAmount() {
  const v = $('amount-input').value.replace(/[^0-9]/g, '');
  return v ? parseInt(v, 10) : 0;
}
// 空欄は0円として保存する
function renderSheet() {
  if (!sheetState) return;
  const dateEl = $('sheet-date');
  dateEl.textContent = formatDate(sheetState.date) + ' に入れる';
  dateEl.classList.toggle('not-today', sheetState.date !== todayKey);

  // プリセット（各自別。長押しで現在の入力を上書き）
  const row = $('preset-row');
  row.innerHTML = '';
  presets.forEach((p, i) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'preset' + (sheetState.presetIndex === i ? ' active' : '');
    btn.innerHTML = '<div class="preset-icon"></div><div class="preset-name"></div><div class="preset-amount"></div>';
    btn.querySelector('.preset-icon').textContent = p.icon;
    btn.querySelector('.preset-name').textContent = p.name;
    btn.querySelector('.preset-amount').textContent = yen(p.amount);
    let longPressed = false;
    let timer = null;
    btn.addEventListener('pointerdown', () => {
      longPressed = false;
      timer = setTimeout(() => {
        longPressed = true;
        const amount = sheetAmount();
        const memo = $('memo-input').value.trim();
        presets[i] = {
          // アイコンは選択中カテゴリのもの、名前はメモ（なければカテゴリ名）に合わせる
          icon: catIcon(sheetState.type, sheetState.category),
          name: [...(memo || sheetState.category)].slice(0, PRESET_NAME_MAX).join(''),
          amount, type: sheetState.type, category: sheetState.category,
        };
        savePresets();
        sheetState.presetIndex = i;
        renderSheet();
        toast('プリセットを上書きしたよ');
      }, 600);
    });
    const cancel = () => clearTimeout(timer);
    btn.addEventListener('pointerup', cancel);
    btn.addEventListener('pointerleave', cancel);
    btn.addEventListener('pointercancel', cancel);
    btn.addEventListener('click', () => {
      if (longPressed) return;
      sheetState.type = p.type;
      sheetState.category = categories[p.type].some((c) => c.name === p.category)
        ? p.category : categories[p.type][0].name;
      sheetState.presetIndex = i;
      $('amount-input').value = String(p.amount);
      renderSheet();
    });
    row.appendChild(btn);
  });

  // 支出／収入
  for (const btn of $('type-seg').querySelectorAll('button')) {
    btn.classList.toggle('active', btn.dataset.type === sheetState.type);
  }
  document.querySelector('.amount-row').classList.toggle('in', sheetState.type === 'in');
  $('who-label').textContent = sheetState.type === 'in' ? '受け取った人' : '払った人';

  // カテゴリ（削除済みカテゴリの記録を編集する時は、そのチップも出す）
  const cats = $('category-chips');
  cats.innerHTML = '';
  const chipCats = categories[sheetState.type].slice();
  if (!chipCats.some((c) => c.name === sheetState.category)) {
    chipCats.unshift({ name: sheetState.category, icon: '✨' });
  }
  for (const c of chipCats) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'chip' + (sheetState.category === c.name ? ' active' : '');
    chip.textContent = c.icon + ' ' + c.name;
    chip.addEventListener('click', () => {
      sheetState.category = c.name;
      sheetState.presetIndex = -1;
      renderSheet();
    });
    cats.appendChild(chip);
  }
  // 払った人／受け取った人（初期値は自分）
  const who = $('who-chips');
  who.innerHTML = '';
  for (const name of memberNames()) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'chip' + (sheetState.who === name ? ' active' : '');
    chip.textContent = name;
    chip.addEventListener('click', () => { sheetState.who = name; renderSheet(); });
    who.appendChild(chip);
  }
}
for (const btn of $('type-seg').querySelectorAll('button')) {
  btn.addEventListener('click', () => {
    if (!sheetState || sheetState.type === btn.dataset.type) return;
    sheetState.type = btn.dataset.type;
    sheetState.category = categories[sheetState.type][0].name;
    sheetState.presetIndex = -1;
    renderSheet();
  });
}
$('amount-input').addEventListener('input', () => {
  if (sheetState) sheetState.presetIndex = -1;
  renderSheetPresetsOnly();
});
function renderSheetPresetsOnly() {
  const row = $('preset-row');
  [...row.children].forEach((el, i) => {
    el.classList.toggle('active', sheetState && sheetState.presetIndex === i);
  });
}

$('btn-save').addEventListener('click', async () => {
  if (!sheetState) return;
  const amountRaw = $('amount-input').value.replace(/[^0-9]/g, '');
  const amount = sheetAmount();
  const time = $('time-input').value || '';
  const memo = $('memo-input').value.trim();
  if (!amountRaw && !time && !sheetState.id) { toast('金額か時刻を入れてね'); return; }
  if (time && !memo) { toast('予定の名前を入れてね'); return; }
  const wantEntry = !!amountRaw || !!sheetState.id;
  if (wantEntry) {
    const dup = entries.find((e) =>
      e.id !== sheetState.id && e.date === sheetState.date &&
      e.type === sheetState.type && e.amount === amount && e.category === sheetState.category);
    if (dup) {
      const ok = await confirmDialog(
        '同じ日に、同じ金額・同じカテゴリの記録があるよ。\n2人で二重に入れてない？\n\n' +
        formatDate(dup.date) + ' ' + dup.category + ' ' + yen(dup.amount) + '（' + dup.who + '）',
        'このまま保存');
      if (!ok) return;
    }
  }
  let entryId = sheetState.id;
  if (wantEntry) {
    const payer = memberByName(sheetState.who);
    const row = {
      household_id: household.id,
      entry_date: sheetState.date,
      type: sheetState.type,
      amount,
      category: sheetState.category,
      payer_id: payer ? payer.userId : myUserId,
      payer_name: sheetState.who,
      memo,
      updated_at: new Date().toISOString(),
    };
    let error = null;
    if (sheetState.id) {
      ({ error } = await sb.from('entries').update(row).eq('id', sheetState.id));
    } else {
      row.created_by = myUserId;
      row.created_by_name = settings.myName;
      const res = await sb.from('entries').insert(row).select('id').single();
      error = res.error;
      if (res.data) entryId = res.data.id;
    }
    if (error) { toast('保存できなかった。通信を確認してね'); return; }
  }
  // 時刻があれば予定も一緒に入れる／直す。時刻を消したら予定だけ消える
  if (time) {
    const prow = {
      household_id: household.id, plan_date: sheetState.date, plan_time: time,
      title: memo, entry_id: entryId || null, created_by_name: settings.myName,
    };
    let perr;
    if (sheetState.planId) ({ error: perr } = await sb.from('plans').update(prow).eq('id', sheetState.planId));
    else ({ error: perr } = await sb.from('plans').insert(Object.assign(prow, { created_by: myUserId })));
    if (perr) { toast('予定の保存に失敗したよ'); return; }
  } else if (sheetState.planId) {
    await sb.from('plans').delete().eq('id', sheetState.planId);
  }
  toast((sheetState.id || sheetState.planId) ? '直したよ' : '保存したよ');
  closeSheet();
  await loadEntries();
  await loadPlans();
  renderAll();
});
$('btn-delete').addEventListener('click', async () => {
  if (!sheetState || (!sheetState.id && !sheetState.planId)) return;
  const ok = await confirmDialog('これを削除する？', '削除する');
  if (!ok) return;
  if (sheetState.planId) await sb.from('plans').delete().eq('id', sheetState.planId);
  if (sheetState.id) {
    const { error } = await sb.from('entries').delete().eq('id', sheetState.id);
    if (error) { toast('削除できなかった。通信を確認してね'); return; }
  }
  closeSheet();
  await loadEntries();
  await loadPlans();
  renderAll();
  toast('削除したよ');
});

/* ---------- カテゴリ編集 ---------- */
let catEditType = 'out';
let catEditorSource = 'sheet'; // 'sheet'（入力シート） | 'drawer'（設定ドロワー）

function openCatEditor(source) {
  catEditorSource = source === 'drawer' ? 'drawer' : 'sheet';
  // 入力シートからは支出／収入に合わせ、設定からは支出で開く
  catEditType = catEditorSource === 'sheet' && sheetState ? sheetState.type : 'out';
  $('btn-cat-back').textContent = catEditorSource === 'drawer' ? '設定に戻る' : '入力に戻る';
  catWarning('');
  renderCatEditor();
  $('cat-sheet').classList.remove('hidden');
  $('cat-sheet-backdrop').classList.remove('hidden');
}
function closeCatEditor() {
  $('cat-sheet').classList.add('hidden');
  $('cat-sheet-backdrop').classList.add('hidden');
  if (catEditorSource === 'drawer') {
    // 設定ドロワーは開いたままにして、入力シートは開かない
    $('drawer').classList.add('open');
    $('drawer').setAttribute('aria-hidden', 'false');
    $('drawer-backdrop').classList.remove('hidden');
  } else if (sheetState) {
    // 金額・メモの入力欄は触らないので、編集中の入力はそのまま残る
    renderSheet();
  }
}
$('btn-cat-edit').addEventListener('click', () => openCatEditor('sheet'));
$('btn-drawer-cat-edit').addEventListener('click', () => openCatEditor('drawer'));
$('btn-cat-close').addEventListener('click', closeCatEditor);
$('btn-cat-back').addEventListener('click', closeCatEditor);
$('cat-sheet-backdrop').addEventListener('click', closeCatEditor);

function catWarning(msg) {
  const el = $('cat-editor-warning');
  el.textContent = msg || '';
  el.classList.toggle('hidden', !msg);
}
function validateCatName(type, rawName, excludeIndex) {
  const name = rawName.trim();
  if (!name) return 'カテゴリ名を入れてね';
  if (charCount(name) > CAT_NAME_MAX) {
    return 'カテゴリ名は' + CAT_NAME_MAX + '文字までだよ（いま' + charCount(name) + '文字）';
  }
  const dup = categories[type].some((c, i) => i !== excludeIndex && c.name === name);
  if (dup) return '「' + name + '」はもうあるよ';
  return '';
}
function fixPresetCategories() {
  let changed = false;
  for (const p of presets) {
    const list = categories[p.type] || categories.out;
    if (!list.some((c) => c.name === p.category)) {
      p.category = list[0].name;
      changed = true;
    }
  }
  if (changed) savePresets();
  if (sheetState && !categories[sheetState.type].some((c) => c.name === sheetState.category)) {
    // 編集中の記録が削除済みカテゴリの場合はそのまま残す。新規入力だけ寄せる
    if (!sheetState.id) sheetState.category = categories[sheetState.type][0].name;
  }
}
function afterCategoriesChanged() {
  saveCategories();
  renderCatEditor();
  renderAll();
  if (sheetState) renderSheet();
}
function renderCatEditor() {
  for (const btn of $('cat-type-seg').querySelectorAll('button')) {
    btn.classList.toggle('active', btn.dataset.catType === catEditType);
  }
  const list = categories[catEditType];
  const container = $('cat-editor-list');
  container.innerHTML = '';
  list.forEach((cat, i) => {
    const row = document.createElement('div');
    row.className = 'cat-row';

    const iconInput = document.createElement('input');
    iconInput.type = 'text';
    iconInput.className = 'cat-icon-input';
    iconInput.value = cat.icon;
    iconInput.setAttribute('aria-label', cat.name + 'のアイコン');
    iconInput.addEventListener('input', () => {
      const v = iconInput.value.trim();
      const bad = !v || firstGrapheme(v) !== v;
      iconInput.classList.toggle('invalid', bad);
      catWarning(bad ? 'アイコンは絵文字1つにしてね' : '');
    });
    iconInput.addEventListener('change', () => {
      const v = iconInput.value.trim();
      if (!v || firstGrapheme(v) !== v) { iconInput.value = cat.icon; return; }
      iconInput.classList.remove('invalid');
      catWarning('');
      if (v !== cat.icon) { cat.icon = v; afterCategoriesChanged(); }
    });

    const nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.className = 'cat-name-input';
    nameInput.value = cat.name;
    nameInput.setAttribute('aria-label', 'カテゴリ名');
    nameInput.addEventListener('input', () => {
      const err = validateCatName(catEditType, nameInput.value, i);
      nameInput.classList.toggle('invalid', !!err);
      catWarning(err);
    });
    nameInput.addEventListener('change', () => {
      const name = nameInput.value.trim();
      const err = validateCatName(catEditType, name, i);
      if (err) {
        nameInput.value = cat.name;
        nameInput.classList.add('invalid');
        catWarning(err);
        return;
      }
      nameInput.classList.remove('invalid');
      catWarning('');
      if (name === cat.name) { nameInput.value = cat.name; return; }
      const oldName = cat.name;
      cat.name = name;
      // 名前変更は記録・プリセットにも反映する（削除の時だけ記録を残す）
      for (const e of entries) {
        if (e.type === catEditType && e.category === oldName) e.category = name;
      }
      for (const p of presets) {
        if (p.type === catEditType && p.category === oldName) p.category = name;
      }
      if (sheetState && sheetState.type === catEditType && sheetState.category === oldName) {
        sheetState.category = name;
      }
      saveEntries();
      savePresets();
      afterCategoriesChanged();
    });

    const mkBtn = (label, aria, disabled, onClick, danger) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'cat-mini-btn' + (danger ? ' danger' : '');
      b.textContent = label;
      b.disabled = !!disabled;
      b.setAttribute('aria-label', aria);
      b.addEventListener('click', onClick);
      return b;
    };
    const upBtn = mkBtn('↑', cat.name + 'を上へ', i === 0, () => {
      [list[i - 1], list[i]] = [list[i], list[i - 1]];
      catWarning('');
      afterCategoriesChanged();
    });
    const downBtn = mkBtn('↓', cat.name + 'を下へ', i === list.length - 1, () => {
      [list[i + 1], list[i]] = [list[i], list[i + 1]];
      catWarning('');
      afterCategoriesChanged();
    });
    const delBtn = mkBtn('🗑', cat.name + 'を削除', list.length <= 1, async () => {
      const ok = await confirmDialog(
        '「' + cat.name + '」を削除する？\n記録はそのまま残るよ。', '削除する');
      if (!ok) return;
      list.splice(i, 1);
      fixPresetCategories();
      catWarning('');
      afterCategoriesChanged();
      toast('カテゴリを削除したよ');
    }, true);

    row.append(iconInput, nameInput, upBtn, downBtn, delBtn);
    container.appendChild(row);
  });
}
for (const btn of $('cat-type-seg').querySelectorAll('button')) {
  btn.addEventListener('click', () => {
    catEditType = btn.dataset.catType;
    catWarning('');
    renderCatEditor();
  });
}
$('cat-add-name').addEventListener('input', (ev) => {
  const err = ev.target.value.trim()
    ? validateCatName(catEditType, ev.target.value, -1) : '';
  ev.target.classList.toggle('invalid', !!err);
  catWarning(err);
});
$('cat-add-icon').addEventListener('input', (ev) => {
  const v = ev.target.value.trim();
  const bad = !!v && firstGrapheme(v) !== v;
  ev.target.classList.toggle('invalid', bad);
  catWarning(bad ? 'アイコンは絵文字1つにしてね' : '');
});
$('btn-cat-add').addEventListener('click', () => {
  const nameInput = $('cat-add-name');
  const iconInput = $('cat-add-icon');
  const name = nameInput.value.trim();
  const err = validateCatName(catEditType, name, -1);
  if (err) {
    nameInput.classList.add('invalid');
    catWarning(err);
    return;
  }
  const iconRaw = iconInput.value.trim();
  if (iconRaw && firstGrapheme(iconRaw) !== iconRaw) {
    iconInput.classList.add('invalid');
    catWarning('アイコンは絵文字1つにしてね');
    return;
  }
  const list = categories[catEditType];
  list.push({
    name,
    icon: iconRaw || '✨',
    color: CAT_COLORS[list.length % CAT_COLORS.length],
  });
  nameInput.value = '';
  iconInput.value = '';
  nameInput.classList.remove('invalid');
  iconInput.classList.remove('invalid');
  catWarning('');
  afterCategoriesChanged();
  toast('カテゴリを追加したよ');
});
$('btn-cat-reset').addEventListener('click', async () => {
  const ok = await confirmDialog(
    'カテゴリを初期値に戻す？\n支出・収入の両方が戻るよ。記録は消えないよ。', '戻す');
  if (!ok) return;
  categories = JSON.parse(JSON.stringify(DEFAULT_CATEGORIES));
  fixPresetCategories();
  catWarning('');
  afterCategoriesChanged();
  toast('カテゴリを初期値に戻したよ');
});

/* ---------- プリセット編集（設定ドロワーから） ---------- */
function openPresetEditor() {
  presetWarning('');
  renderPresetEditor();
  $('preset-sheet').classList.remove('hidden');
  $('preset-sheet-backdrop').classList.remove('hidden');
}
function closePresetEditor() {
  $('preset-sheet').classList.add('hidden');
  $('preset-sheet-backdrop').classList.add('hidden');
  // 設定ドロワーは開いたままに戻る
  $('drawer').classList.add('open');
  $('drawer').setAttribute('aria-hidden', 'false');
  $('drawer-backdrop').classList.remove('hidden');
  if (sheetState) renderSheet();
}
$('btn-drawer-preset-edit').addEventListener('click', openPresetEditor);
$('btn-preset-close').addEventListener('click', closePresetEditor);
$('btn-preset-back').addEventListener('click', closePresetEditor);
$('preset-sheet-backdrop').addEventListener('click', closePresetEditor);

function presetWarning(msg) {
  const el = $('preset-editor-warning');
  el.textContent = msg || '';
  el.classList.toggle('hidden', !msg);
}
function validatePresetName(rawName, excludeIndex) {
  const name = rawName.trim();
  if (!name) return 'プリセット名を入れてね';
  if (charCount(name) > PRESET_NAME_MAX) {
    return 'プリセット名は' + PRESET_NAME_MAX + '文字までだよ（いま' + charCount(name) + '文字）';
  }
  const dup = presets.some((p, i) => i !== excludeIndex && p.name === name);
  if (dup) return '「' + name + '」はもうあるよ';
  return '';
}
function renderPresetEditor() {
  const container = $('preset-editor-list');
  container.innerHTML = '';
  presets.forEach((preset, i) => {
    const block = document.createElement('div');
    block.className = 'preset-edit-block';

    const row = document.createElement('div');
    row.className = 'preset-edit-row';

    const iconInput = document.createElement('input');
    iconInput.type = 'text';
    iconInput.className = 'preset-icon-input';
    iconInput.value = preset.icon;
    iconInput.setAttribute('aria-label', preset.name + 'のアイコン');
    iconInput.addEventListener('input', () => {
      const v = iconInput.value.trim();
      const bad = !v || firstGrapheme(v) !== v;
      iconInput.classList.toggle('invalid', bad);
      presetWarning(bad ? 'アイコンは絵文字1つにしてね' : '');
    });
    iconInput.addEventListener('change', () => {
      const v = iconInput.value.trim();
      if (!v || firstGrapheme(v) !== v) { iconInput.value = preset.icon; return; }
      iconInput.classList.remove('invalid');
      presetWarning('');
      if (v !== preset.icon) { preset.icon = v; savePresets(); }
    });

    const nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.className = 'preset-name-input';
    nameInput.value = preset.name;
    nameInput.placeholder = 'プリセット名';
    nameInput.setAttribute('aria-label', 'プリセット名');
    nameInput.addEventListener('input', () => {
      const err = validatePresetName(nameInput.value, i);
      nameInput.classList.toggle('invalid', !!err);
      presetWarning(err);
    });
    nameInput.addEventListener('change', () => {
      const name = nameInput.value.trim();
      const err = validatePresetName(name, i);
      if (err) {
        nameInput.value = preset.name;
        nameInput.classList.add('invalid');
        presetWarning(err);
        return;
      }
      nameInput.classList.remove('invalid');
      presetWarning('');
      nameInput.value = name;
      if (name !== preset.name) { preset.name = name; savePresets(); }
    });

    const amountInput = document.createElement('input');
    amountInput.type = 'text';
    amountInput.inputMode = 'numeric';
    amountInput.pattern = '[0-9]*';
    amountInput.className = 'preset-amount-input';
    amountInput.value = String(preset.amount);
    amountInput.placeholder = '0';
    amountInput.setAttribute('aria-label', preset.name + 'の金額');
    amountInput.addEventListener('input', () => {
      // 空欄は0円。即時保存する（再描画はしないので入力は途切れない）
      const digits = amountInput.value.replace(/[^0-9]/g, '');
      preset.amount = digits ? parseInt(digits, 10) : 0;
      savePresets();
    });
    amountInput.addEventListener('change', () => {
      amountInput.value = String(preset.amount);
    });

    row.append(iconInput, nameInput, amountInput);

    // カテゴリ（支出／収入のグループ付きプルダウン。選ぶとタイプも合う）
    const catRow = document.createElement('div');
    catRow.className = 'preset-cat-row';
    const catLabel = document.createElement('span');
    catLabel.className = 'preset-cat-label';
    catLabel.textContent = 'カテゴリ';
    const select = document.createElement('select');
    select.className = 'preset-cat-select';
    select.setAttribute('aria-label', preset.name + 'のカテゴリ');
    for (const type of ['out', 'in']) {
      const group = document.createElement('optgroup');
      group.label = type === 'out' ? '支出' : '収入';
      for (const c of categories[type]) {
        const opt = document.createElement('option');
        opt.textContent = c.icon + ' ' + c.name;
        opt.dataset.type = type;
        opt.dataset.category = c.name;
        if (preset.type === type && preset.category === c.name) opt.selected = true;
        group.appendChild(opt);
      }
      select.appendChild(group);
    }
    select.addEventListener('change', () => {
      const opt = select.options[select.selectedIndex];
      if (!opt) return;
      preset.type = opt.dataset.type;
      preset.category = opt.dataset.category;
      savePresets();
    });
    catRow.append(catLabel, select);

    block.append(row, catRow);
    container.appendChild(block);
  });
}

/* ---------- トークン（タイマー版と同じ数値・挙動） ---------- */
const TOKEN_MAX = 50000;      // 1000%
const TOKEN_INITIAL = 3000;   // 60%
let tokens = store.get('tokens', null);
if (typeof tokens !== 'number' || !isFinite(tokens)) tokens = TOKEN_INITIAL;
tokens = Math.max(0, Math.min(TOKEN_MAX, Math.floor(tokens)));
function saveTokens() { store.set('tokens', tokens); }
function renderTokens() {
  const pct = Math.floor(tokens / 50); // 5000 = 100%、切り捨て
  $('token-percent').textContent = tokens >= TOKEN_MAX ? '1000%(MAX)' : pct + '%';
  $('token-fill').style.width = Math.min(100, pct) + '%'; // ゲージは100%で止まる
  $('btn-token-ad').disabled = tokens >= TOKEN_MAX; // MAXの時だけ押せない
}
function chargeTokens() {
  if (tokens >= TOKEN_MAX) return;
  tokens = Math.min(TOKEN_MAX, tokens + 600);
  saveTokens();
  renderTokens();
  toast('+600チャージしたよ');
}
$('btn-token-ad').addEventListener('click', chargeTokens);
$('btn-token-paid').addEventListener('click', () => toast('準備中'));

/* トークン0のダイアログ。
   0になった瞬間と、0のまま開いた時に出す。「あとで」で閉じたら
   次のタブ切替でまた出す。入力シートを開いている間は出さず、
   シートを閉じたあとのタブ切替まで待つ。 */
let tokenZeroDialogOpen = false;
let tokenZeroPending = false; // 次のタブ切替で出す分
async function showTokenZeroDialog() {
  if (tokens > 0) { tokenZeroPending = false; return; }
  if (tokenZeroDialogOpen) return;
  if (sheetState || dialogResolve) { tokenZeroPending = true; return; }
  tokenZeroPending = false;
  tokenZeroDialogOpen = true;
  const watchAd = await confirmDialog(
    'トークンがなくなりました。広告を見るとトークンが回復します',
    '広告を見る', '有料プラン（近日公開）'); // 「あとで」はなし。逃げ道は有料プランのみ
  tokenZeroDialogOpen = false;
  if (watchAd) chargeTokens(); // web試作なので実際の広告はなしで+300
  else { toast('準備中'); showTokenZeroDialog(); } // 有料は近日公開なのでダイアログに戻る
}
setInterval(() => {
  if (document.visibilityState !== 'visible' || tokens <= 0) return;
  tokens -= 1; // 表示中は1秒1ポイント、0で止まる（マイナスにならない）
  saveTokens();
  renderTokens();
  if (tokens === 0) showTokenZeroDialog();
}, 1000);

/* ---------- 設定ドロワー・テーマ ---------- */
function applyTheme() {
  const c = THEME_COLORS[settings.themeIndex] || THEME_COLORS[0];
  const root = document.documentElement.style;
  root.setProperty('--theme', c.theme);
  root.setProperty('--theme-text', settings.dark && settings.themeIndex === 0 ? '#f48fb1' : c.text);
  root.setProperty('--theme-pale', settings.dark ? c.paleDark : c.pale);
  document.body.classList.toggle('dark', settings.dark);
  $('icon-moon').classList.toggle('hidden', settings.dark);
  $('icon-sun').classList.toggle('hidden', !settings.dark);
  $('btn-drawer-dark').textContent = settings.dark ? '☀️ ライトにする' : '🌙 ダークにする';
  $('name-pill').textContent = memberNames().join(' & ');
  const dots = $('theme-dots');
  dots.innerHTML = '';
  THEME_COLORS.forEach((color, i) => {
    const dot = document.createElement('button');
    dot.type = 'button';
    dot.className = 'theme-dot' + (settings.themeIndex === i ? ' active' : '');
    dot.style.background = color.theme;
    dot.setAttribute('aria-label', 'テーマカラー' + (i + 1));
    dot.addEventListener('click', () => {
      settings.themeIndex = i;
      saveSettings();
      applyTheme();
    });
    dots.appendChild(dot);
  });
}
function toggleDark() {
  settings.dark = !settings.dark;
  saveSettings();
  applyTheme();
}
$('btn-dark').addEventListener('click', toggleDark);
$('btn-drawer-dark').addEventListener('click', toggleDark);

function openDrawer() {
  renderTokens();
  $('setting-my-name').value = settings.myName;
  $('drawer').classList.add('open');
  $('drawer').setAttribute('aria-hidden', 'false');
  $('drawer-backdrop').classList.remove('hidden');
}
function closeDrawer() {
  $('drawer').classList.remove('open');
  $('drawer').setAttribute('aria-hidden', 'true');
  $('drawer-backdrop').classList.add('hidden');
}
$('btn-settings').addEventListener('click', openDrawer);
$('btn-drawer-close').addEventListener('click', closeDrawer);
$('drawer-backdrop').addEventListener('click', closeDrawer);
$('setting-my-name').addEventListener('change', async (ev) => {
  const name = ev.target.value.trim();
  if (!name || name === settings.myName) { ev.target.value = settings.myName; return; }
  if (historyFilter === settings.myName) historyFilter = name;
  settings.myName = name;
  saveSettings();
  if (sb && household) {
    await sb.rpc('rename_me', { p_display_name: name });
    await loadHousehold();
  }
  applyTheme(); renderAll();
});
$('btn-delete-account').addEventListener('click', async () => {
  const ok = await confirmDialog('アカウントを削除する？\n自分の参加が消えます。最後の1人の場合は家計簿の記録も全部消えます。', '削除する');
  if (!ok) return;
  const ok2 = await confirmDialog('本当に削除する？\nこの操作は戻せません。', '本当に削除する');
  if (!ok2) return;
  const { error } = await sb.rpc('delete_my_account');
  if (error) { toast('削除できなかった。通信を確認してね'); return; }
  await sb.auth.signOut();
  localStorage.removeItem('kakeibo-entries');
  location.reload();
});

/* ---------- タブ ---------- */
function renderAll() {
  renderCalendar();
  renderHistory();
  renderStats();
  renderRegister();
}
for (const tab of document.querySelectorAll('.tab')) {
  tab.addEventListener('click', () => {
    const switched = !tab.classList.contains('active');
    for (const t of document.querySelectorAll('.tab')) t.classList.toggle('active', t === tab);
    for (const view of document.querySelectorAll('.view')) view.classList.add('hidden');
    $('view-' + tab.dataset.tab).classList.remove('hidden');
    renderAll();
    window.scrollTo(0, 0);
    // トークン0で「あとで」にしていたら、タブ切替のタイミングでまた出す
    if (switched && tokenZeroPending) showTokenZeroDialog();
  });
}

/* ---------- 共有（Supabase） ---------- */
async function loadHousehold() {
  const { data, error } = await sb.rpc('my_household');
  if (error || !data || !data.length) return false;
  household = { id: data[0].household_id, inviteCode: data[0].invite_code };
  members = data.map((r) => ({ userId: r.user_id, name: r.display_name, isMe: r.is_me }));
  const me = members.find((m) => m.isMe);
  if (me) { settings.myName = me.name; saveSettings(); }
  return true;
}
async function loadEntries() {
  if (!household) return;
  const { data, error } = await sb.from('entries')
    .select('*')
    .eq('household_id', household.id)
    .order('entry_date', { ascending: false })
    .limit(2000);
  if (error) return;
  entries = data.map((r) => ({
    id: r.id, date: r.entry_date, type: r.type, amount: r.amount,
    category: r.category, who: r.payer_name || '', memo: r.memo || '',
    createdBy: r.created_by_name || '',
  }));
  saveEntries();
}
async function loadPlans() {
  if (!household) return;
  const { data, error } = await sb.from('plans')
    .select('*')
    .eq('household_id', household.id)
    .order('plan_date', { ascending: true })
    .limit(2000);
  if (error) return;
  plans = data.map((r) => ({
    id: r.id, date: r.plan_date, time: r.plan_time ? r.plan_time.slice(0, 5) : '',
    title: r.title, who: r.created_by_name || '', entryId: r.entry_id || null,
  }));
  savePlans();
}
function subscribeEntries() {
  if (!household) return;
  sb.channel('entries-' + household.id)
    .on('postgres_changes',
      { event: '*', schema: 'public', table: 'entries', filter: 'household_id=eq.' + household.id },
      async () => { await loadEntries(); renderAll(); })
    .on('postgres_changes',
      { event: '*', schema: 'public', table: 'plans', filter: 'household_id=eq.' + household.id },
      async () => { await loadPlans(); renderAll(); })
    .subscribe();
}
async function enterApp() {
  $('start-screen').classList.add('hidden');
  await loadEntries();
  await loadPlans();
  subscribeEntries();
  applyTheme();
  renderAll();
}
async function startWithName(name) {
  const { data: sessionData } = await sb.auth.getSession();
  if (!sessionData.session) {
    const { error } = await sb.auth.signInAnonymously();
    if (error) throw error;
  }
  const { data: userData } = await sb.auth.getUser();
  myUserId = userData.user.id;
  const invite = new URLSearchParams(location.search).get('invite');
  if (invite) {
    const { error } = await sb.rpc('claim_household_invite',
      { p_invite_code: invite, p_display_name: name });
    if (error) throw error;
    history.replaceState(null, '', location.pathname);
  } else if (!(await loadHousehold())) {
    const { error } = await sb.rpc('create_household', { p_display_name: name });
    if (error) throw error;
  }
  if (!(await loadHousehold())) throw new Error('household not found');
  settings.myName = name;
  saveSettings();
  await enterApp();
}
$('btn-start').addEventListener('click', async () => {
  const name = $('start-name').value.trim();
  if (!name) { toast('名前を入れてね'); return; }
  $('btn-start').disabled = true;
  try {
    await startWithName(name);
    if (tokens <= 0) showTokenZeroDialog();
  } catch (e) {
    toast('始められなかった。通信を確認してね');
  } finally {
    $('btn-start').disabled = false;
  }
});
async function initShared() {
  if (!sb) { $('start-screen').classList.remove('hidden'); return; }
  const invite = new URLSearchParams(location.search).get('invite');
  const { data: sessionData } = await sb.auth.getSession();
  if (sessionData.session && !invite) {
    const { data: userData } = await sb.auth.getUser();
    myUserId = userData.user.id;
    if (await loadHousehold()) {
      await enterApp();
      if (tokens <= 0) showTokenZeroDialog();
      return;
    }
  }
  if (invite) {
    $('start-note').textContent = '招待された家計簿に参加します。名前を入れてね。';
  }
  if (settings.myName && settings.myName !== 'おぢ') $('start-name').value = settings.myName;
  $('start-screen').classList.remove('hidden');
}

renderCatEditor();
renderNoticeSettings();
$('btn-notice-open').addEventListener('click', () => {
  $('drawer-main').classList.add('hidden');
  $('drawer-notice').classList.remove('hidden');
});
$('btn-notice-back').addEventListener('click', () => {
  $('drawer-notice').classList.add('hidden');
  $('drawer-main').classList.remove('hidden');
});
applyTheme();
renderTokens();
renderAll();
initShared();
