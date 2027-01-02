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
  memo: [
    { name: '予定', icon: '📅', color: '#a5d6a7' },
    { name: '仕事', icon: '💼', color: '#90caf9' },
    { name: '買い物', icon: '🛒', color: '#f48fb1' },
    { name: 'その他', icon: '✨', color: '#c5cbe8' },
  ],
};
const CAT_COLORS = ['#f48fb1', '#90caf9', '#a5d6a7', '#ffcc80', '#ce93d8', '#80cbc4', '#e6cf7a', '#b0bec5'];
const CAT_NAME_MAX = 8;
const PRESET_NAME_MAX = 8;
const THEME_COLORS = [
  { theme: '#ef4444', text: '#dc2626', pale: '#fee2e2', paleDark: '#4a2222' },
  { theme: '#f97316', text: '#ea580c', pale: '#ffedd5', paleDark: '#4a2f1a' },
  { theme: '#eab308', text: '#a16207', pale: '#fef9c3', paleDark: '#45401a' },
  { theme: '#ec4899', text: '#db2777', pale: '#fce7f3', paleDark: '#4a2b3a' },
  { theme: '#1e40af', text: '#1e40af', pale: '#dbeafe', paleDark: '#1d2a48' },
  { theme: '#38bdf8', text: '#0284c7', pale: '#e0f2fe', paleDark: '#1d3448' },
  { theme: '#a855f7', text: '#9333ea', pale: '#f3e8ff', paleDark: '#382440' },
  { theme: '#16a34a', text: '#15803d', pale: '#dcfce7', paleDark: '#22382a' },
  { theme: '#84cc16', text: '#4d7c0f', pale: '#ecfccb', paleDark: '#33401c' },
  { theme: '#2dd4bf', text: '#0f766e', pale: '#ccfbf1', paleDark: '#1c3532' },
  { theme: '#262626', text: '#262626', pale: '#e5e5e5', paleDark: '#333333' },
  { theme: '#f8fafc', text: '#475569', pale: '#f1f5f9', paleDark: '#3a4149' },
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
  { myName: 'おぢ', partnerName: 'そばちゃん', themeIndex: 3, theme12: true, dark: false },
  store.get('settings', {})
);
let entries = store.get('entries', null);
let presets = store.get('presets', null) || JSON.parse(JSON.stringify(DEFAULT_PRESETS));

function sanitizeCategories(raw) {
  const result = {};
  for (const type of ['out', 'in', 'memo']) {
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
    creatorAvatarHTML(e.createdBy) + '<span class="entry-main"><span class="entry-title"></span>' +
    '<span class="entry-sub"></span></span>' +
    '<span class="entry-amount ' + e.type + '">' +
    (e.amount === 0 ? '' : e.type === 'in' ? '+' : '−') + yen(e.amount) + '</span>';
  const whoText = e.who || '';
  if (e.memo) {
    btn.querySelector('.entry-title').textContent = catIcon(e.type, e.category) + ' ' + e.memo;
    btn.querySelector('.entry-sub').remove();
  } else {
    // メモが無い記録はアイコン＋払った人のみ（カテゴリ名は出さない）
    btn.querySelector('.entry-title').textContent = catIcon(e.type, e.category) + ' ' + e.category;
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
  $('sum-in-label').textContent = '収入';
  $('sum-in').textContent = yen(t.inn);
  $('sum-out').textContent = yen(t.out);
  $('sum-total').textContent = (t.rest < 0 ? '−' : '') + yen(t.rest);
  const allRest = totals(entries).rest;
  $('sum-rest').textContent = (allRest < 0 ? '−' : '') + yen(allRest);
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
  btn.innerHTML = creatorAvatarHTML(pl.who) + '<span class="entry-main">' +
     '<span class="entry-title"></span><span class="entry-sub"></span></span>';
  btn.querySelector('.entry-title').textContent =
    (pl.category ? catIcon('memo', pl.category) + ' ' : '') + (pl.time ? pl.time + '  ' : '') + pl.title;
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
    if (key === 'morning' && on) {
      const t = noticeSettings.morningTime || '07:00';
      row.children[0].children[1].textContent = '朝 ' + t + ' に今日の予定をまとめて';
      const chips = document.createElement('div');
      chips.className = 'notice-minutes';
      const input = document.createElement('input');
      input.type = 'time'; input.value = t; input.setAttribute('aria-label', '今日のまとめの時刻');
      input.addEventListener('change', () => {
        noticeSettings.morningTime = input.value || '07:00';
        store.set('notice', noticeSettings);
        renderNoticeSettings();
      });
      chips.appendChild(input);
      box.appendChild(chips);
    }
    if (key === 'planSoon' && on) {
      const mins = noticeSettings.planSoonMinutes || 10;
      row.children[0].children[1].textContent = '開始の' + mins + '分前';
      const chips = document.createElement('div');
      chips.className = 'notice-minutes';
      for (const m of [5, 10, 15, 30, 60]) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'notice-minute' + (m === mins ? ' active' : '');
        b.textContent = m + '分前';
        b.addEventListener('click', () => {
          noticeSettings.planSoonMinutes = m;
          store.set('notice', noticeSettings);
          renderNoticeSettings();
        });
        chips.appendChild(b);
      }
      box.appendChild(chips);
    }
  }
  const soundRow = document.createElement('div');
  soundRow.className = 'notice-row';
  soundRow.innerHTML = '<div><div>お知らせ音</div><div class="sub">アプリ版で鳴る音</div></div>';
  box.appendChild(soundRow);
  const soundChips = document.createElement('div');
  soundChips.className = 'notice-minutes';
  const sounds = [['A','ピピピッ'],['B','ベル'],['D','速いピピピピ'],['E','チャイム'],['F','電話ベル'],['G','ブザー'],['H','学校チャイム'],['I','3連'],['J','上がる'],['K','マリンバ'],['L','ピアノ'],['M','水滴'],['N','やわらかいベル'],['O','小鳥'],['P','ポンッ'],['Q','ピロッ'],['R','ポップ'],['S','チーン'],['T','下がる'],['U','コンコン'],['V','キラキラ']];
  for (const [id, name] of sounds) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'notice-minute' + ((noticeSettings.sound || 'A') === id ? ' active' : '');
    b.textContent = name;
    b.addEventListener('click', () => {
      noticeSettings.sound = id;
      playNoticeSound(id);
      store.set('notice', noticeSettings);
      renderNoticeSettings();
    });
    soundChips.appendChild(b);
  }
  box.appendChild(soundChips);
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


/* ---------- メンバーアイコン（ピクトグラム76種） ---------- */
const MEMBER_ICONS = [["#66bb6a", "<path fill=\"#fff\" d=\"M10 22V7a2.8 2.8 0 0 1 5.6 0v15Z\"/><path fill=\"#fff\" d=\"M10 14H7.5A2.5 2.5 0 0 1 5 11.5V9h2.4v2.5H10Z\"/><path fill=\"#fff\" d=\"M15.6 12h1.9V9.5H20V12a2.5 2.5 0 0 1-2.5 2.5h-1.9Z\"/>"], ["#ffb300", "<path fill=\"#fff\" d=\"M12 2.8l2.9 5.9 6.5.9-4.7 4.5 1.1 6.4L12 17.4l-5.8 3.1 1.1-6.4L2.6 9.6l6.5-.9Z\"/>"], ["#7e57c2", "<path fill=\"#fff\" d=\"M20.5 14.2A9 9 0 1 1 9.8 3.5a7.2 7.2 0 0 0 10.7 10.7Z\"/><path fill=\"#fff\" d=\"M17.5 4l.7 1.8L20 6.5l-1.8.7-.7 1.8-.7-1.8L15 6.5l1.8-.7Z\"/>"], ["#ef5350", "<path fill=\"#fff\" d=\"M12 20.8S3.2 15.6 2.6 9.9A5.2 5.2 0 0 1 12 6.4a5.2 5.2 0 0 1 9.4 3.5c-.6 5.7-9.4 10.9-9.4 10.9Z\"/><ellipse cx=\"7.5\" cy=\"9.5\" rx=\"1.6\" ry=\"2.4\" fill=\"currentColor\" opacity=\".35\" transform=\"rotate(-20 7.5 9.5)\"/>"], ["#ffa726", "<g stroke=\"#fff\" stroke-width=\"2.4\" stroke-linecap=\"round\"><path d=\"M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3M5 5l2.1 2.1M16.9 16.9L19 19M19 5l-2.1 2.1M7.1 16.9L5 19\"/></g><circle cx=\"12\" cy=\"12\" r=\"4.6\" fill=\"#fff\"/>"], ["#5c6bc0", "<path fill=\"#fff\" d=\"M5 11V4.2L9.2 7h5.6L19 4.2V11a7.2 7.2 0 1 1-14 0Z\"/>"], ["#4fc3f7", "<path fill=\"#fff\" d=\"M3.5 16.5c5.5 1 10-1.2 12-6.8l4.5-2.2-1.2 4.3c.8 5.5-3.4 9.7-8.8 9.7H5.5l2.2-3.4H3.5Z\"/><path fill=\"currentColor\" opacity=\".45\" d=\"M8 15.5c2.5.3 5-1 6.2-3.4-2.8-.6-5.4.8-6.2 3.4Z\"/>"], ["#e53935", "<path fill=\"#fff\" d=\"M12.4 7.2c.8-2.2 2.8-3.6 5.2-3.7.1 2.5-1.4 4.4-3.8 4.7Z\"/><path fill=\"#fff\" d=\"M12 8.6C8.2 6.4 3.8 9.2 3.8 14c0 4.2 3 7.4 5.2 7.4 1 0 1.9-.5 3-.5s2 .5 3 .5c2.2 0 5.2-3.2 5.2-7.4 0-4.8-4.4-7.6-8.2-5.4Z\"/><ellipse cx=\"8\" cy=\"13\" rx=\"1.4\" ry=\"2.6\" fill=\"currentColor\" opacity=\".3\" transform=\"rotate(-15 8 13)\"/>"], ["#fdd835", "<path fill=\"#fff\" d=\"M4.8 19.5C2.8 12.2 8 4.8 16.2 3.8c3.2-.4 5.4 1.8 4.4 5-1.2 8.4-8.6 12.6-15.8 10.7Z\"/><path d=\"M7.2 17.2c3-5.2 6.4-8.6 10.6-10.8\" stroke=\"currentColor\" stroke-width=\"1.6\" fill=\"none\" stroke-linecap=\"round\"/>"], ["#90caf9", "<path fill=\"#fff\" d=\"M7 19a4.4 4.4 0 1 1 .7-8.76A6 6 0 0 1 19.2 12 4 4 0 0 1 18 19Z\"/>"], ["#42a5f5", "<path fill=\"#fff\" d=\"M7 15a4.4 4.4 0 1 1 .7-8.76A6 6 0 0 1 19.2 8 4 4 0 0 1 18 15Z\"/><g stroke=\"#fff\" stroke-width=\"2.2\" stroke-linecap=\"round\"><path d=\"M8 17.5l-1 3M12.5 17.5l-1 3M17 17.5l-1 3\"/></g>"], ["#795548", "<path fill=\"#fff\" d=\"M5.5 3.5h12a1.5 1.5 0 0 1 1.5 1.5v15.5H7A2.5 2.5 0 0 1 4.5 18V5A1.5 1.5 0 0 1 5.5 3.5Z\"/><path d=\"M8.5 8h7M8.5 11.5h7\" stroke=\"currentColor\" stroke-width=\"1.7\" stroke-linecap=\"round\"/>"], ["#ff7043", "<path fill=\"#fff\" d=\"M3.5 11.5L12 3.8l8.5 7.7-1.8 2L12 7.4l-6.7 6.1Z\"/><path fill=\"#fff\" d=\"M6 10.8V20.5h12v-9.7l-6-5.4Z\"/><path fill=\"currentColor\" d=\"M10 20.5v-5.2h4v5.2Z\"/>"], ["#78909c", "<path fill=\"#fff\" d=\"M5.2 15.8l1.6-6.2A2.4 2.4 0 0 1 9.1 7.8h5.8a2.4 2.4 0 0 1 2.3 1.8l1.6 6.2Z\"/><path fill=\"#fff\" d=\"M3.8 15.8h16.4a1 1 0 0 1 1 1v3.7h-3.4a2.8 2.8 0 0 1-5.6 0H11.8a2.8 2.8 0 0 1-5.6 0H2.8v-3.7a1 1 0 0 1 1-1Z\"/><circle cx=\"9\" cy=\"20.5\" r=\"1.7\" fill=\"currentColor\"/><circle cx=\"15\" cy=\"20.5\" r=\"1.7\" fill=\"currentColor\"/><path fill=\"currentColor\" opacity=\".5\" d=\"M8 13.5l.8-3.2h6.4l.8 3.2Z\"/>"], ["#26c6da", "<rect x=\"5.5\" y=\"2.8\" width=\"13\" height=\"15\" rx=\"3.5\" fill=\"#fff\"/><path fill=\"currentColor\" opacity=\".55\" d=\"M8 6h8v4.5H8Z\"/><circle cx=\"9\" cy=\"14\" r=\"1.1\" fill=\"currentColor\"/><circle cx=\"15\" cy=\"14\" r=\"1.1\" fill=\"currentColor\"/><path d=\"M8.2 21.5l2-3.7M15.8 21.5l-2-3.7\" stroke=\"#fff\" stroke-width=\"2.2\" stroke-linecap=\"round\"/>"], ["#a1887f", "<circle cx=\"6.5\" cy=\"6.5\" r=\"3.2\" fill=\"#fff\"/><circle cx=\"17.5\" cy=\"6.5\" r=\"3.2\" fill=\"#fff\"/><circle cx=\"12\" cy=\"13.5\" r=\"7.5\" fill=\"#fff\"/><ellipse cx=\"12\" cy=\"16.5\" rx=\"3\" ry=\"2.2\" fill=\"currentColor\" opacity=\".5\"/>"], ["#90a4ae", "<circle cx=\"6.5\" cy=\"6.5\" r=\"3.4\" fill=\"#fff\"/><circle cx=\"17.5\" cy=\"6.5\" r=\"3.4\" fill=\"#fff\"/><circle cx=\"12\" cy=\"13.5\" r=\"7.5\" fill=\"#fff\"/><ellipse cx=\"9\" cy=\"12.5\" rx=\"1.8\" ry=\"2.4\" fill=\"currentColor\" transform=\"rotate(-20 9 12.5)\"/><ellipse cx=\"15\" cy=\"12.5\" rx=\"1.8\" ry=\"2.4\" fill=\"currentColor\" transform=\"rotate(20 15 12.5)\"/>"], ["#ba68c8", "<path fill=\"#fff\" d=\"M11 11C8 5.5 3.5 4.5 2.8 7.5 2.2 10.2 5 12 8 12.2 5.2 13 3.4 15 4.2 17.4c.9 2.7 5 1.6 6.8-2.6ZM13 11c3-5.5 7.5-6.5 8.2-3.5.6 2.7-2.2 4.5-5.2 4.7 2.8.8 4.6 2.8 3.8 5.2-.9 2.7-5 1.6-6.8-2.6Z\"/><rect x=\"11\" y=\"8\" width=\"2\" height=\"10\" rx=\"1\" fill=\"#fff\"/>"], ["#fb8c00", "<circle cx=\"12\" cy=\"13.5\" r=\"8\" fill=\"#fff\"/><path fill=\"#fff\" d=\"M12 6c.5-2 2.2-3.2 4.4-3.2-.2 2.2-1.8 3.6-4 3.7Z\"/><rect x=\"11.2\" y=\"4.8\" width=\"1.6\" height=\"2.4\" rx=\".8\" fill=\"#fff\"/>"], ["#6d4c41", "<path fill=\"#fff\" d=\"M4 9h13v6a5 5 0 0 1-5 5h-3a5 5 0 0 1-5-5Z\"/><path d=\"M17 10.5h1.8a3 3 0 0 1 0 6H17\" stroke=\"#fff\" stroke-width=\"2\" fill=\"none\"/><path d=\"M8 6c0-1.2 1-1.6 1-2.8M12.5 6c0-1.2 1-1.6 1-2.8\" stroke=\"#fff\" stroke-width=\"1.8\" fill=\"none\" stroke-linecap=\"round\"/>"], ["#546e7a", "<rect x=\"3\" y=\"8\" width=\"18\" height=\"12\" rx=\"2.5\" fill=\"#fff\"/><path fill=\"#fff\" d=\"M8.5 8L10 5h4l1.5 3Z\"/><circle cx=\"12\" cy=\"14\" r=\"3.8\" fill=\"currentColor\"/><circle cx=\"12\" cy=\"14\" r=\"1.8\" fill=\"#fff\"/>"], ["#42a5f5", "<circle cx=\"12\" cy=\"12\" r=\"9\" fill=\"#fff\"/><path d=\"M12 3v18M3.8 8.5c5 2.6 11.4 2.6 16.4 0M3.8 15.5c5-2.6 11.4-2.6 16.4 0\" stroke=\"currentColor\" stroke-width=\"1.7\" fill=\"none\"/>"], ["#5c6bc0", "<path fill=\"#fff\" d=\"M12 3a9 9 0 0 1 9 9c-1.8-1.4-3.6-1.4-5.4 0-1.2-1-2.4-1.4-3.6-1.4s-2.4.4-3.6 1.4C6.6 10.6 4.8 10.6 3 12a9 9 0 0 1 9-9Z\"/><path d=\"M12 12v6.5a2.5 2.5 0 0 0 5 0\" stroke=\"#fff\" stroke-width=\"2.2\" fill=\"none\" stroke-linecap=\"round\"/>"], ["#ffb300", "<circle cx=\"8\" cy=\"15\" r=\"5\" fill=\"#fff\"/><circle cx=\"8\" cy=\"15\" r=\"2\" fill=\"currentColor\"/><path d=\"M11.5 11.5L20 3M16.5 6.5l3 3M14 9l2.4 2.4\" stroke=\"#fff\" stroke-width=\"2.6\" stroke-linecap=\"round\"/>"], ["#f9a825", "<path fill=\"#fff\" d=\"M3.5 8l4.5 3.5L12 5l4 6.5L20.5 8l-1.6 10H5.1Z\"/><rect x=\"5\" y=\"19.5\" width=\"14\" height=\"2\" rx=\"1\" fill=\"#fff\"/>"], ["#26c6da", "<path fill=\"#fff\" d=\"M7 3.5h10l4 5.5L12 21 3 9Z\"/><path d=\"M3 9h18M12 21L8.5 9l2-5.5M12 21L15.5 9l-2-5.5\" stroke=\"currentColor\" stroke-width=\"1.4\" fill=\"none\"/>"], ["#26a69a", "<circle cx=\"6.5\" cy=\"16.5\" r=\"4\" stroke=\"#fff\" stroke-width=\"2.2\" fill=\"none\"/><circle cx=\"17.5\" cy=\"16.5\" r=\"4\" stroke=\"#fff\" stroke-width=\"2.2\" fill=\"none\"/><path d=\"M6.5 16.5L10 9h5l2.5 7.5M10 9L8.8 6.5H6.5M15 9l-1.2-3h2.7\" stroke=\"#fff\" stroke-width=\"2\" fill=\"none\" stroke-linecap=\"round\" stroke-linejoin=\"round\"/>"], ["#f8bbd0", "<path fill=\"#fff\" d=\"M6 6l3 1.5M18 6l-3 1.5\" stroke=\"#fff\" stroke-width=\"2.6\" stroke-linecap=\"round\"/><circle cx=\"12\" cy=\"13.5\" r=\"7.5\" fill=\"#fff\"/><ellipse cx=\"12\" cy=\"15\" rx=\"3\" ry=\"2.2\" fill=\"currentColor\"/><circle cx=\"10.8\" cy=\"15\" r=\".7\" fill=\"#fff\"/><circle cx=\"13.2\" cy=\"15\" r=\".7\" fill=\"#fff\"/>"], ["#66bb6a", "<circle cx=\"7.5\" cy=\"7\" r=\"3\" fill=\"#fff\"/><circle cx=\"16.5\" cy=\"7\" r=\"3\" fill=\"#fff\"/><ellipse cx=\"12\" cy=\"14.5\" rx=\"8\" ry=\"6.5\" fill=\"#fff\"/><circle cx=\"7.5\" cy=\"7\" r=\"1.2\" fill=\"currentColor\"/><circle cx=\"16.5\" cy=\"7\" r=\"1.2\" fill=\"currentColor\"/>"], ["#fdd835", "<circle cx=\"12\" cy=\"13.5\" r=\"7.5\" fill=\"#fff\"/><path fill=\"#fff\" d=\"M12 6c-.5-2 .5-3.8 2.5-4.5.3 2-.7 3.8-2.5 4.5Z\"/><path fill=\"currentColor\" d=\"M10 14.5h4l-2 2.2Z\"/>"], ["#f8bbd0", "<path fill=\"#fff\" d=\"M12 7c4.5-1.5 8.5 1.5 8.5 6.5 0 4.5-3.8 7.5-8.5 7.5S3.5 18 3.5 13.5C3.5 8.5 7.5 5.5 12 7Z\"/><path d=\"M12 7c-1.8 4-1.8 9.5 0 14\" stroke=\"currentColor\" stroke-width=\"1.8\" fill=\"none\"/><path fill=\"#fff\" d=\"M12.5 6.5c.3-2.2 2-3.8 4.3-4-.1 2.3-1.7 4-4.3 4Z\"/>"], ["#f48fb1", "<circle cx=\"12\" cy=\"9\" r=\"6\" fill=\"#fff\"/><path fill=\"#fff\" d=\"M6.5 13.5h11L12 22Z\"/><path d=\"M8.5 16l5 3.5M15.5 16l-5 3.5\" stroke=\"currentColor\" stroke-width=\"1.3\"/>"], ["#f06292", "<circle cx=\"12\" cy=\"12\" r=\"9\" fill=\"#fff\"/><circle cx=\"12\" cy=\"12\" r=\"3.4\" fill=\"currentColor\"/><g fill=\"currentColor\"><circle cx=\"8\" cy=\"7.5\" r=\"1\"/><circle cx=\"16\" cy=\"8\" r=\"1\"/><circle cx=\"7\" cy=\"15\" r=\"1\"/><circle cx=\"16.5\" cy=\"15.5\" r=\"1\"/></g>"], ["#ffb300", "<path fill=\"#fff\" d=\"M12 3c3.8 3.4 6 7.6 6 11.5a6 6.2 0 1 1-12 0C6 10.6 8.2 6.4 12 3Z\"/><circle cx=\"12\" cy=\"15\" r=\"2.8\" fill=\"currentColor\" opacity=\".65\"/>"], ["#fdd835", "<path fill=\"#fff\" d=\"M13.5 2L5 13.5h5L8.5 22 19 10h-5.5Z\"/>"], ["#5e35b1", "<path fill=\"#fff\" d=\"M7 3l1.2 3L11 7.2 8.2 8.4 7 11.4 5.8 8.4 3 7.2 5.8 6Z\"/><path fill=\"#fff\" d=\"M17 9l1 2.4 2.4 1-2.4 1L17 15.8l-1-2.4-2.4-1 2.4-1Z\"/><path fill=\"#fff\" d=\"M11 14l.9 2.2 2.2.9-2.2.9-.9 2.2-.9-2.2-2.2-.9 2.2-.9Z\"/>"], ["#ef5350", "<ellipse cx=\"12\" cy=\"9\" rx=\"6.5\" ry=\"7.5\" fill=\"#fff\"/><path fill=\"#fff\" d=\"M10.8 16.5h2.4L12 18.8Z\"/><path d=\"M12 18.8c-1.5 1.2 1.5 2 0 3.4\" stroke=\"#fff\" stroke-width=\"1.7\" fill=\"none\" stroke-linecap=\"round\"/>"], ["#90caf9", "<rect x=\"3\" y=\"6\" width=\"18\" height=\"13\" rx=\"2\" fill=\"#fff\"/><path d=\"M4 8l8 6 8-6\" stroke=\"currentColor\" stroke-width=\"1.9\" fill=\"none\" stroke-linecap=\"round\"/>"], ["#66bb6a", "<path fill=\"#fff\" d=\"M6.5 3.5h3l1.8 5-2.3 1.8a13 13 0 0 0 4.7 4.7l1.8-2.3 5 1.8v3a2 2 0 0 1-2.2 2C10.5 18.8 5.2 13.5 4.5 5.7a2 2 0 0 1 2-2.2Z\"/>"], ["#546e7a", "<circle cx=\"12\" cy=\"12\" r=\"9\" fill=\"#fff\"/><path d=\"M12 7v5l3.5 2\" stroke=\"currentColor\" stroke-width=\"2.2\" fill=\"none\" stroke-linecap=\"round\"/>"], ["#8d6e63", "<rect x=\"3\" y=\"6.5\" width=\"18\" height=\"12\" rx=\"2.5\" fill=\"#fff\"/><path fill=\"currentColor\" opacity=\".55\" d=\"M14 11h7v4h-7a2 2 0 0 1 0-4Z\"/><circle cx=\"16.5\" cy=\"13\" r=\"1\" fill=\"#fff\"/>"], ["#5c6bc0", "<rect x=\"4\" y=\"8\" width=\"16\" height=\"12\" rx=\"2.5\" fill=\"#fff\"/><path d=\"M9 8V6.5A2.5 2.5 0 0 1 11.5 4h1A2.5 2.5 0 0 1 15 6.5V8\" stroke=\"#fff\" stroke-width=\"2.4\" fill=\"none\"/><rect x=\"10\" y=\"12.5\" width=\"4\" height=\"3\" rx=\"1\" fill=\"currentColor\"/>"], ["#ef6c00", "<path fill=\"#fff\" d=\"M3 16.5V8l6 1.5c1.8 2.8 4.8 4.5 9 5l3 .8v3.2a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.5Z\"/><path d=\"M4.5 18.5h16\" stroke=\"currentColor\" stroke-width=\"1.6\"/>"], ["#455a64", "<circle cx=\"7\" cy=\"14\" r=\"4.2\" stroke=\"#fff\" stroke-width=\"2.4\" fill=\"none\"/><circle cx=\"17\" cy=\"14\" r=\"4.2\" stroke=\"#fff\" stroke-width=\"2.4\" fill=\"none\"/><path d=\"M11.2 13h1.6M3 12.5L4.5 8M21 12.5L19.5 8\" stroke=\"#fff\" stroke-width=\"2.2\" stroke-linecap=\"round\"/>"], ["#ab47bc", "<path fill=\"#fff\" d=\"M12 3a9 9 0 1 0 0 18c1.8 0 2.2-1.4 1.4-2.6-.7-1 .2-2.4 1.6-2.4h1.5A4.5 4.5 0 0 0 21 11.5C21 6.8 17 3 12 3Z\"/><g fill=\"currentColor\"><circle cx=\"8\" cy=\"8.5\" r=\"1.6\"/><circle cx=\"13\" cy=\"7\" r=\"1.6\"/><circle cx=\"7.5\" cy=\"13.5\" r=\"1.6\"/></g>"], ["#43a047", "<path fill=\"#fff\" d=\"M12 4L22 20H2Z\"/><path fill=\"currentColor\" d=\"M12 11.5L16.5 20h-9Z\"/>"], ["#ffb300", "<circle cx=\"12\" cy=\"12\" r=\"9\" fill=\"#fff\"/><circle cx=\"8.8\" cy=\"10\" r=\"1.3\" fill=\"currentColor\"/><circle cx=\"15.2\" cy=\"10\" r=\"1.3\" fill=\"currentColor\"/><path d=\"M7.5 14c1.2 2 2.8 3 4.5 3s3.3-1 4.5-3\" stroke=\"currentColor\" stroke-width=\"1.9\" fill=\"none\" stroke-linecap=\"round\"/>"], ["#78909c", "<circle cx=\"12\" cy=\"12\" r=\"9\" fill=\"#fff\"/><circle cx=\"8.8\" cy=\"10\" r=\"1.3\" fill=\"currentColor\"/><circle cx=\"15.2\" cy=\"10\" r=\"1.3\" fill=\"currentColor\"/><path d=\"M8.5 15.5h7\" stroke=\"currentColor\" stroke-width=\"1.9\" stroke-linecap=\"round\"/>"], ["#ef5350", "<circle cx=\"12\" cy=\"12.5\" r=\"8.5\" fill=\"#fff\"/><path d=\"M6.5 8l3.5 1.8M17.5 8L14 9.8\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\"/><circle cx=\"9\" cy=\"11.5\" r=\"1.2\" fill=\"currentColor\"/><circle cx=\"15\" cy=\"11.5\" r=\"1.2\" fill=\"currentColor\"/><path d=\"M8 17c1.2-1.4 2.6-2 4-2s2.8.6 4 2\" stroke=\"currentColor\" stroke-width=\"1.9\" fill=\"none\" stroke-linecap=\"round\"/>"], ["#42a5f5", "<circle cx=\"12\" cy=\"12\" r=\"9\" fill=\"#fff\"/><circle cx=\"9\" cy=\"11\" r=\"1.2\" fill=\"currentColor\"/><circle cx=\"15\" cy=\"11\" r=\"1.2\" fill=\"currentColor\"/><path d=\"M8.4 17.6c1-1.8 2.2-2.6 3.6-2.6s2.6.8 3.6 2.6\" stroke=\"currentColor\" stroke-width=\"1.9\" fill=\"none\" stroke-linecap=\"round\"/><path fill=\"currentColor\" d=\"M5.6 12.8c.8 1.1 1.2 2 1.2 2.8a1.2 1.2 0 1 1-2.4 0c0-.8.4-1.7 1.2-2.8ZM18.4 12.8c.8 1.1 1.2 2 1.2 2.8a1.2 1.2 0 1 1-2.4 0c0-.8.4-1.7 1.2-2.8Z\"/>"], ["#7e57c2", "<circle cx=\"12\" cy=\"12\" r=\"6.2\" fill=\"#fff\"/><path d=\"M7 9.5c2.8 1.4 7.2 1.4 10 0M7.4 14.8c2.6 1.2 6.6 1.2 9.2 0\" stroke=\"currentColor\" stroke-width=\"1.5\" fill=\"none\"/><ellipse cx=\"12\" cy=\"12\" rx=\"10.5\" ry=\"3.4\" fill=\"none\" stroke=\"#fff\" stroke-width=\"2.2\" transform=\"rotate(-18 12 12)\"/>"], ["#f48fb1", "<ellipse cx=\"8.6\" cy=\"6.4\" rx=\"2.5\" ry=\"5\" fill=\"#fff\" transform=\"rotate(-10 8.6 6.4)\"/><ellipse cx=\"15.4\" cy=\"6.4\" rx=\"2.5\" ry=\"5\" fill=\"#fff\" transform=\"rotate(10 15.4 6.4)\"/><ellipse cx=\"8.8\" cy=\"6.8\" rx=\"1.1\" ry=\"3.2\" fill=\"currentColor\" opacity=\".55\" transform=\"rotate(-10 8.8 6.8)\"/><ellipse cx=\"15.2\" cy=\"6.8\" rx=\"1.1\" ry=\"3.2\" fill=\"currentColor\" opacity=\".55\" transform=\"rotate(10 15.2 6.8)\"/><circle cx=\"12\" cy=\"15.2\" r=\"7\" fill=\"#fff\"/><circle cx=\"9.6\" cy=\"14.6\" r=\"1.1\" fill=\"currentColor\"/><circle cx=\"14.4\" cy=\"14.6\" r=\"1.1\" fill=\"currentColor\"/><path d=\"M11.2 16.6h1.6l-.8 1Z\" fill=\"currentColor\"/><path d=\"M12 17.6c0 .8-.7 1.2-1.4 1M12 17.6c0 .8.7 1.2 1.4 1\" stroke=\"currentColor\" stroke-width=\"1.4\" fill=\"none\" stroke-linecap=\"round\"/><circle cx=\"7.6\" cy=\"16.8\" r=\"1.3\" fill=\"currentColor\" opacity=\".45\"/><circle cx=\"16.4\" cy=\"16.8\" r=\"1.3\" fill=\"currentColor\" opacity=\".45\"/>"]];
const ICON_COLORS = ['#ef4444','#f97316','#eab308','#ec4899','#1e40af','#38bdf8','#a855f7','#16a34a','#84cc16','#2dd4bf','#262626','#f8fafc'];
function memberIconIndex(m, idx) {
  const n = m && m.icon != null ? parseInt(m.icon, 10) : NaN;
  return Number.isFinite(n) && MEMBER_ICONS[n] ? n : (idx || 0) % MEMBER_ICONS.length;
}
function memberIconColor(m, idx) {
  if (m && m.iconColor) return m.iconColor;
  if (m && m.isMe) return ICON_COLORS[settings.themeIndex];
  return MEMBER_ICONS[memberIconIndex(m, idx)][0];
}
function creatorAvatarHTML(name) {
  const idx = members.findIndex((m) => m.name === name);
  return memberAvatarHTML(idx >= 0 ? members[idx] : null, idx >= 0 ? idx : 0, 30);
}
function memberAvatarHTML(m, idx, size) {
  const i = memberIconIndex(m, idx);
  const color = memberIconColor(m, idx);
  const px = size || 48;
  return '<div class="member-avatar" style="width:' + px + 'px;height:' + px + 'px;background:' + color + ';color:' + color + '">' +
    '<svg viewBox="0 0 24 24" width="' + Math.round(px * 0.68) + '" height="' + Math.round(px * 0.68) + '">' +
    MEMBER_ICONS[i][1].split('#fff').join(color === '#f8fafc' ? '#64748b' : '#fff') + '</svg></div>';
}
async function loadMemberIcons() {
  if (!sb || !household) return;
  try {
    const { data } = await sb.from('household_members').select('user_id,icon,icon_color').eq('household_id', household.id);
    if (data) for (const r of data) {
      const m = members.find((x) => x.userId === r.user_id);
      if (m) { m.icon = r.icon; m.iconColor = r.icon_color; }
    }
    const me = members.find((x) => x.isMe);
    const saved = store.get('my-icon', null);
    if (me && saved && (!me.iconColor || !me.icon)) { me.icon = saved.icon; me.iconColor = saved.color; }
  } catch (e) { /* アイコン列がまだ無ければ自動割り当て */ }
}
let pickerIcon = 0;
let pickerColor = null;
function renderIconPicker(keep) {
  if (!keep) {
    const me = members.find((m) => m.isMe);
    const myIdx = Math.max(0, members.findIndex((m) => m.isMe));
    pickerIcon = memberIconIndex(me, myIdx);
    pickerColor = memberIconColor(me, myIdx);
  }
  const grid = $('icon-grid');
  grid.innerHTML = '';
  MEMBER_ICONS.forEach((icon, i) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'icon-choice' + (i === pickerIcon ? ' active' : '');
    b.style.background = pickerColor;
    b.style.color = pickerColor;
    b.innerHTML = '<svg viewBox="0 0 24 24" width="30" height="30">' +
      icon[1].split('#fff').join(pickerColor === '#f8fafc' ? '#64748b' : '#fff') + '</svg>';
    b.addEventListener('click', async () => { pickerIcon = i; renderIconPicker(true); await saveMyIcon(); });
    grid.appendChild(b);
  });
  const colors = $('icon-colors');
  colors.innerHTML = '';
  for (const c of ICON_COLORS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'icon-color-dot' + (c === pickerColor ? ' active' : '');
    b.style.background = c;
    b.addEventListener('click', async () => {
      pickerColor = c;
      const ti = ICON_COLORS.indexOf(c);
      if (ti >= 0) { settings.themeIndex = ti; saveSettings(); applyTheme(); }
      renderIconPicker(true);
      await saveMyIcon();
    });
    colors.appendChild(b);
  }
  $('icon-preview').innerHTML = memberAvatarHTML({ icon: String(pickerIcon), iconColor: pickerColor }, 0, 64);
}
async function saveMyIconColorOnly() {
  const me = members.find((m) => m.isMe);
  if (!me) return;
  const myIdx = Math.max(0, members.findIndex((m) => m.isMe));
  pickerIcon = memberIconIndex(me, myIdx);
  pickerColor = me.iconColor;
  await saveMyIcon();
}
async function saveMyIcon() {
  const me = members.find((m) => m.isMe);
  if (me) { me.icon = String(pickerIcon); me.iconColor = pickerColor; }
  store.set('my-icon', { icon: String(pickerIcon), color: pickerColor });
  renderRegister();
  renderMyAvatar();
  if (!sb || !household || !me) return;
  try {
    await sb.from('household_members')
      .update({ icon: String(pickerIcon), icon_color: pickerColor })
      .eq('household_id', household.id).eq('user_id', me.userId);
  } catch (e) { /* 保存できなくても表示は変える */ }
}

/* ---------- 登録 ---------- */
setInterval(async () => {
  if (document.hidden || !sb || !household) return;
  const before = members.map((m) => m.userId + m.name).join(',');
  if (await loadHousehold()) {
    const after = members.map((m) => m.userId + m.name).join(',');
    if (before !== after) { renderRegister(); renderAll(); }
  }
}, 4000);
function renderRegister() {
  const list = $('pair-list');
  list.innerHTML = '';
  const people = members.length
    ? members.map((m, idx) => ({ name: m.name, sub: m.isMe ? '自分' : 'メンバー', member: m, idx }))
    : [{ name: settings.myName, sub: '自分', member: null, idx: 0 }];
  for (const p of people) {
    const row = document.createElement('div');
    row.className = 'pair-row';
    row.innerHTML = memberAvatarHTML(p.member, p.idx, 48) +
      '<div><div class="pair-name"></div><div class="pair-sub"></div></div>';
    if (!p.member || p.member.isMe) {
      const av = row.querySelector('.member-avatar');
      av.style.cursor = 'pointer';
      av.title = 'アイコンを変える';
      av.addEventListener('click', () => {
        openDrawer();
        renderIconPicker();
        $('drawer-main').classList.add('hidden');
        $('drawer-icon').classList.remove('hidden');
      });
    }
    row.querySelector('.pair-name').textContent = p.name;
    row.querySelector('.pair-sub').textContent = p.sub;
    list.appendChild(row);
  }
}
$('btn-invite-link').addEventListener('click', async () => {
  const url = 'https://aralechan0523jp.github.io/sukiyaki-games/kakeibo/?invite=' + (household ? household.inviteCode : '');
  try {
    if (navigator.share) { await navigator.share({ title: 'シェアできる家計簿付きカレンダー', text: '一緒に家計簿つけよう', url }); return; }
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

$('btn-invite-join').addEventListener('click', async () => {
  const code = $('invite-code-input').value.trim().toUpperCase();
  if (!code) { toast('招待コードを入れてね'); return; }
  if (household && code === household.inviteCode) { toast('それは自分のコードだよ'); return; }
  if (!confirm('自分の記録も持って、相手のカレンダーに参加する？')) return;
  const { error } = await sb.rpc('claim_household_invite',
    { p_invite_code: code, p_display_name: settings.myName || 'メンバー' });
  if (error) { toast('コードが見つからなかったよ'); return; }
  toast('参加したよ');
  location.reload();
});

$('btn-leave').addEventListener('click', async () => {
  if (members.length < 2) { toast('今は一人だよ'); return; }
  if (!confirm('ペアを解除する？自分の記録だけ持って一人になるよ')) return;
  const { error } = await sb.rpc('leave_household', { p_display_name: settings.myName || 'メンバー' });
  if (error) { toast('解除できなかったよ'); return; }
  toast('解除したよ');
  location.reload();
});


function playNoticeSound(id) {
  try {
    const ctx = playNoticeSound.ctx || (playNoticeSound.ctx = new (window.AudioContext || window.webkitAudioContext)());
    if (ctx.state === 'suspended') ctx.resume();
    const notes = {A:[880,880,1320],B:[1568],D:[1047,1047,1047,1047],E:[1047,784],F:[1568,1568,1568],G:[220],H:[659,523,587,784],I:[880,880,880],J:[523,659,784],K:[784],L:[523],M:[1175],N:[1319],O:[2093,1760],P:[392],Q:[988,1319],R:[659],S:[2093],T:[784,659,523],U:[440,440],V:[1568,2093,2637]};
    (notes[id] || notes.A).forEach((f, i) => {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.type = (id === 'G' || id === 'U') ? 'square' : 'sine';
      o.frequency.value = f;
      const t = ctx.currentTime + i * 0.14;
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.18, t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.35);
      o.connect(g).connect(ctx.destination);
      o.start(t); o.stop(t + 0.4);
    });
  } catch (e) {}
}

/* ---------- 入力シート ---------- */
let sheetState = null; // { id|null, date, type, category, who, presetIndex }

function openSheet(entry, plan) {
  const linkedPlan = plan || (entry ? plans.find((pl) => pl.entryId === entry.id) : null);
  sheetState = entry
    ? { id: entry.id, planId: linkedPlan ? linkedPlan.id : null, date: entry.date, type: entry.type, category: entry.category, who: entry.who, presetIndex: -1 }
    : { id: null, planId: linkedPlan ? linkedPlan.id : null, date: linkedPlan ? linkedPlan.date : selectedDate, type: linkedPlan && !linkedPlan.entryId ? 'memo' : 'out', category: linkedPlan && linkedPlan.category ? linkedPlan.category : (linkedPlan && !linkedPlan.entryId ? categories.memo[0].name : categories.out[0].name), who: settings.myName, presetIndex: -1 };
  $('sheet-title').textContent = (entry || linkedPlan) ? '編集する' : '＋ 追加';
  $('amount-input').value = entry ? String(entry.amount) : '';
  $('memo-input').value = entry ? (entry.memo || '') : (linkedPlan ? linkedPlan.title : '');
  $('time-input').value = linkedPlan ? (linkedPlan.time || '') : '';
  $('remind-input').value = linkedPlan ? (linkedPlan.remindTime || '') : '';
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
          memo, time: $('time-input').value || '', remind: $('remind-input').value || '', who: sheetState.who,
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
      $('amount-input').value = p.amount ? String(p.amount) : '';
      if (p.memo !== undefined) $('memo-input').value = p.memo;
      if (p.time !== undefined) $('time-input').value = p.time;
      if (p.remind !== undefined) $('remind-input').value = p.remind;
      if (p.who !== undefined) sheetState.who = p.who;
      renderSheet();
    });
    row.appendChild(btn);
  });

  // 支出／収入
  for (const btn of $('type-seg').querySelectorAll('button')) {
    btn.classList.toggle('active', btn.dataset.type === sheetState.type);
  }
  document.querySelector('.amount-row').classList.toggle('in', sheetState.type === 'in');
  const isMemo = sheetState.type === 'memo';
  document.querySelector('.amount-row').style.display = isMemo ? 'none' : '';
  $('category-chips').style.display = '';
  document.querySelector('.cat-edit-row').style.display = '';
  document.querySelectorAll('.who-row')[0].style.display = isMemo ? 'none' : '';
  $('who-label').textContent = sheetState.type === 'in' ? '入力した人' : '払った人';

  // カテゴリ（削除済みカテゴリの記録を編集する時は、そのチップも出す）
  const cats = $('category-chips'); cats.dataset.type = sheetState.type;
  cats.innerHTML = '';
  const chipCats = categories[sheetState.type] ? categories[sheetState.type].slice() : [];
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
    chip.addEventListener('click', () => { sheetState.who = sheetState.who === name ? '' : name; renderSheet(); });
    who.appendChild(chip);
  }
}
for (const btn of $('type-seg').querySelectorAll('button')) {
  btn.addEventListener('click', () => {
    if (!sheetState || sheetState.type === btn.dataset.type) return;
    sheetState.type = btn.dataset.type;
    if (categories[sheetState.type]) sheetState.category = categories[sheetState.type][0].name;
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
  const remindTime = $('remind-input').value || '';
  const memo = $('memo-input').value.trim();
  const isMemo = sheetState.type === 'memo';
  if (isMemo && !memo) { toast('メモを入れてね'); return; }
  if (!isMemo && !amountRaw && !time && !sheetState.id) { toast('金額か時刻を入れてね'); return; }
  if (time && !memo) { toast('予定の名前を入れてね'); return; }
  const wantEntry = !isMemo && (!!amountRaw || !!sheetState.id);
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
      payer_id: payer ? payer.userId : null,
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
  if (time || isMemo) {
    const prow = {
      household_id: household.id, plan_date: sheetState.date, plan_time: time || null, remind_time: remindTime || null,
      title: memo, category: isMemo ? sheetState.category : null, entry_id: entryId || null, created_by_name: settings.myName,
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
    if (!sheetState.id) if (categories[sheetState.type]) sheetState.category = categories[sheetState.type][0].name;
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
  root.setProperty('--theme-text', settings.dark && settings.themeIndex === 3 ? '#f48fb1' : (settings.dark && settings.themeIndex === 10 ? '#a3a3a3' : c.text));
  root.setProperty('--theme-pale', settings.dark ? c.paleDark : c.pale);
  document.body.classList.toggle('dark', settings.dark);
  $('icon-moon').classList.toggle('hidden', settings.dark);
  $('icon-sun').classList.toggle('hidden', !settings.dark);
  $('btn-drawer-dark').textContent = settings.dark ? '☀️ ライトにする' : '🌙 ダークにする';
  const names = memberNames();
  const pillText = names.length > 4 ? names[0] + ' & 他' + (names.length - 1) + '人' : names.join(' & ');
  $('name-pill').textContent = pillText;
  $('name-pill').style.fontSize = (pillText.length <= 12 ? 13 : Math.max(9, Math.floor(13 * 12 / pillText.length))) + 'px';
  const dots = $('theme-dots');
  dots.innerHTML = '';
  THEME_COLORS.forEach((color, i) => {
    const dot = document.createElement('button');
    dot.type = 'button';
    dot.className = 'theme-dot' + (settings.themeIndex === i ? ' active' : '');
    dot.style.background = color.theme;
    dot.setAttribute('aria-label', 'テーマカラー' + (i + 1));
    dot.addEventListener('click', async () => {
      settings.themeIndex = i;
      saveSettings();
      applyTheme();
      const me = members.find((m) => m.isMe);
      if (me) { me.iconColor = ICON_COLORS[i]; renderMyAvatar(); renderRegister(); }
      pickerColor = ICON_COLORS[i];
      await saveMyIconColorOnly();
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
  renderMyAvatar();
  $('drawer-icon').classList.add('hidden');
  $('drawer-notice').classList.add('hidden');
  const dh = $('drawer-help'); if (dh) dh.classList.add('hidden');
  $('drawer-main').classList.remove('hidden');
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
    await sb.from('entries').update({ payer_name: name }).eq('household_id', household.id).eq('payer_id', myUserId);
    await sb.from('entries').update({ created_by_name: name }).eq('household_id', household.id).eq('created_by', myUserId);
    await sb.from('plans').update({ created_by_name: name }).eq('household_id', household.id).eq('created_by', myUserId);
    await loadHousehold();
    await loadEntries();
    await loadPlans();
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
  members = [...new Map(data.map((r) => [r.user_id, { userId: r.user_id, name: r.display_name, isMe: r.is_me }])).values()];
  await loadMemberIcons();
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
    title: r.title, who: r.created_by_name || '', entryId: r.entry_id || null, category: r.category || null,
    remindTime: r.remind_time ? r.remind_time.slice(0, 5) : '',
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
  hideLoading();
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
function hideLoading(){ $('loading-screen').classList.add('hidden'); }
async function initShared() {
  if (!sb) { hideLoading(); $('start-screen').classList.remove('hidden'); return; }
  const invite = new URLSearchParams(location.search).get('invite');
  const { data: sessionData } = await sb.auth.getSession();
  if (sessionData.session && !invite) {
    const { data: userData } = await sb.auth.getUser();
    myUserId = userData.user.id;
    if (await loadHousehold()) {
      await enterApp();
      hideLoading();
      if (tokens <= 0) showTokenZeroDialog();
      return;
    }
  }
  if (invite) {
    $('start-note').textContent = '招待された家計簿に参加します。名前を入れてね。';
  }
  if (settings.myName && settings.myName !== 'おぢ') $('start-name').value = settings.myName;
  hideLoading();
  $('start-screen').classList.remove('hidden');
}

renderCatEditor();
renderNoticeSettings();
$('btn-notice-open').addEventListener('click', () => {
  $('drawer-main').classList.add('hidden');
  $('drawer-notice').classList.remove('hidden');
});
function renderMyAvatar() {
  const me = members.find((m) => m.isMe);
  const idx = Math.max(0, members.findIndex((m) => m.isMe));
  $('btn-my-avatar').innerHTML = memberAvatarHTML(me, idx, 52);
}
$('btn-my-avatar').addEventListener('click', () => {
  renderIconPicker();
  $('drawer-main').classList.add('hidden');
  $('drawer-icon').classList.remove('hidden');
});
$('btn-icon-back').addEventListener('click', () => {
  $('drawer-icon').classList.add('hidden');
  $('drawer-main').classList.remove('hidden');
});
$('btn-notice-back').addEventListener('click', () => {
  $('drawer-notice').classList.add('hidden');
  $('drawer-main').classList.remove('hidden');
});
applyTheme();
renderTokens();
renderAll();
initShared();

/* 引き継ぎ用メール設定（タイマーと同じ形） */
$('btn-link-email').addEventListener('click', async () => {
  const email = window.prompt('引き継ぎ用のメールアドレスを入力してください');
  if (!email) return;
  const password = window.prompt('パスワードを設定してください（6文字以上）');
  if (!password) return;
  const { error } = await sb.auth.updateUser({ email: email.trim(), password });
  if (error) { toast('設定できなかったよ'); return; }
  toast('設定したよ。確認メールのリンクを開いてね');
});

$('btn-switch-account').addEventListener('click', async () => {
  const ok = await confirmDialog('このアカウントには戻れなくなるよ。切り替える？', '切り替える');
  if (!ok) return;
  await sb.auth.signOut();
  location.reload();
});
$('btn-logout').addEventListener('click', async () => {
  const ok = await confirmDialog('ログアウトする？', 'ログアウト');
  if (!ok) return;
  await sb.auth.signOut();
  location.reload();
});

$('btn-email-login').addEventListener('click', async () => {
  const email = window.prompt('メールアドレスを入力してください');
  if (!email) return;
  const password = window.prompt('パスワードを入力してください');
  if (!password) return;
  const { error } = await sb.auth.signInWithPassword({ email: email.trim(), password });
  if (error) { toast('ログインできなかったよ'); return; }
  location.reload();
});

/* 使い方ガイド（初回のみ） */
const GUIDE_PAGES = [
  ['icons/guide1.png', '名前を入力するだけで使えるよ', '1人でも使えます'],
  ['icons/guide2.png', '招待してペアに', '登録タブからコードを教えてペアになろう'],
  ['icons/guide4.png', '予定をシェアできる', 'スケジュールとしても家計簿としても使えるよ'],
];
let guideIndex = 0;
function renderGuide() {
  const track = $('guide-track');
  if (!track.children.length) {
    for (const [icon, title, sub] of GUIDE_PAGES) {
      const page = document.createElement('div');
      page.className = 'guide-page';
      page.innerHTML = '<img class="guide-img" alt=""><div class="guide-title"></div><div class="guide-sub"></div>';
      page.children[0].src = icon;
      page.children[1].textContent = title;
      page.children[2].textContent = sub;
      track.appendChild(page);
    }
    track.addEventListener('scroll', () => {
      const i = Math.round(track.scrollLeft / track.clientWidth);
      if (i !== guideIndex && i >= 0 && i < GUIDE_PAGES.length) { guideIndex = i; renderGuide(); }
    }, { passive: true });
  }
  $('guide-pagenum').textContent = (guideIndex + 1) + ' / ' + GUIDE_PAGES.length;
  $('guide-dots').innerHTML = GUIDE_PAGES.map((_, i) => '<span class="' + (i === guideIndex ? 'on' : '') + '"></span>').join('');
  $('btn-guide-next').textContent = guideIndex === GUIDE_PAGES.length - 1 ? 'はじめる' : '次へ';
  $('btn-guide-skip').style.visibility = guideIndex === GUIDE_PAGES.length - 1 ? 'hidden' : '';
}
function guideGo(i) {
  guideIndex = i;
  $('guide-track').scrollTo({ left: i * $('guide-track').clientWidth, behavior: 'smooth' });
  renderGuide();
}
function closeGuide() {
  $('guide-screen').classList.add('hidden');
  store.set('guide-seen', true);
}
$('btn-guide-next').addEventListener('click', () => {
  if (guideIndex < GUIDE_PAGES.length - 1) guideGo(guideIndex + 1);
  else closeGuide();
});
$('btn-guide-skip').addEventListener('click', closeGuide);
if (!store.get('guide-seen', false)) {
  guideIndex = 0;
  renderGuide();
  $('guide-track').scrollLeft = 0;
  $('guide-screen').classList.remove('hidden');
}

/* ヘルプ */
const HELP_FAQ = [
  ['ペアはどう組む？', '登録タブの招待リンクを送るか、招待コードを相手に入れてもらうと、同じカレンダーを見られるよ。'],
  ['予定と記録の違いは？', '時刻を入れると予定、金額を入れると記録になるよ。両方入れると両方になるね。'],
  ['通知が来ないときは？', '設定の通知設定と、iPhoneの通知許可を確認してね。'],
  ['トークンってなに？', 'アプリを使っている間少しずつ減るよ。広告を見ると回復するね。'],
  ['メンバーを外せる？', '今は外せないよ。招待リンクは知っている人だけに送ってね。'],
];
function renderHelp() {
  const box = $('help-faq');
  box.innerHTML = '';
  for (const [q, a] of HELP_FAQ) {
    const d = document.createElement('details');
    d.className = 'faq-item';
    const sum = document.createElement('summary');
    sum.textContent = q;
    const body = document.createElement('div');
    body.className = 'faq-body';
    body.textContent = a;
    d.appendChild(sum); d.appendChild(body);
    box.appendChild(d);
  }
}
$('btn-help-open').addEventListener('click', () => {
  $('drawer-main').classList.add('hidden');
  $('drawer-help').classList.remove('hidden');
  renderHelp();
});
$('btn-help-back').addEventListener('click', () => {
  $('drawer-help').classList.add('hidden');
  $('drawer-main').classList.remove('hidden');
});
$('btn-help-guide').addEventListener('click', () => {
  guideIndex = 0;
  renderGuide();
  $('guide-track').scrollLeft = 0;
  $('guide-screen').classList.remove('hidden');
});

$('stats-prev').addEventListener('click', () => {
  const d = new Date(viewYear, viewMonth - 1, 1);
  viewYear = d.getFullYear(); viewMonth = d.getMonth();
  renderAll();
});
$('stats-next').addEventListener('click', () => {
  const d = new Date(viewYear, viewMonth + 1, 1);
  viewYear = d.getFullYear(); viewMonth = d.getMonth();
  renderAll();
});

$('guide-screen').addEventListener('touchend', (e) => {
  if (guideTouchX === null) return;
  const dx = e.changedTouches[0].clientX - guideTouchX;
  guideTouchX = null;
  if (Math.abs(dx) < 50) return;
  if (dx < 0 && guideIndex < GUIDE_PAGES.length - 1) { guideIndex++; renderGuide(); }
  if (dx > 0 && guideIndex > 0) { guideIndex--; renderGuide(); }
}, { passive: true });
