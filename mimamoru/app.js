"use strict";
/* ポモドーロ監視アプリ - フロントエンド
   書き込みはすべて Supabase の RPC 経由（直接テーブルを触らない）。
   時刻の判定はサーバー側で行われるため、ここでの表示は目安。 */

const $ = (id) => document.getElementById(id);
const CIRCUMFERENCE = 502.65; // r=80 の円周

let sb = null;            // Supabase クライアント
let currentUser = null;   // auth ユーザー
let myProfile = null;     // profiles 行
let currentSession = null; // 進行中セッション（本人用）
let tickTimer = null;
let heartbeatTimer = null;
let wakeLock = null;
let wakeLockWanted = false; // サボらん側（タイマー使用時）が保持したいか
let supWakeLockWanted = false; // みまもり側（監視タブで対象がいる間）が保持したいか
let supLiveActive = false; // 監視対象がサボらん中／停止中／休憩中（開始待ち含む）か
let lastWakeLockTry = 0;
let realtimeChannel = null;

/* ---------- 共通 ---------- */

function esc(s) {
  return String(s == null ? "" : s)
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function showOnly(id) {
  for (const v of ["view-unconfigured", "view-start", "view-auth", "view-profile", "view-performer", "view-supervisor"]) {
    $(v).classList.toggle("hidden", v !== id);
  }
  $("account-label").classList.toggle("hidden", !(currentUser && myProfile));
  $("btn-settings-open").classList.toggle("hidden", !(currentUser && myProfile));
  $("tabbar").classList.toggle("hidden", !(currentUser && myProfile));
  if (!(currentUser && myProfile)) { closeSettingsDrawer(true); $("view-motibe").classList.add("hidden"); $("view-reserve").classList.add("hidden"); }
}

/* ---------- 設定ドロワー（左スライドメニュー） ---------- */
let drawerCloseTimer = null;
/* 設定一覧は上下2カード。サブ画面（プリセット/目標/評価/プライバシー）を
   開くときは両方隠し、戻るときは両方戻す */
function setSettingsListHidden(hidden) {
  document.querySelectorAll("#view-settings .settings-list-card, #settings-version").forEach((c) =>
    c.classList.toggle("hidden", hidden));
}
/* バージョン表示: アプデのたびにここを増やす */
const APP_VERSION = "1.00.77";
(function renderSettingsVersion() {
  const el = $("settings-version");
  if (el) el.textContent = `バージョン ${APP_VERSION}`;
})();

/* ---------- トークン（試作） ----------
   100%=5000ポイント・最大50000（1000%(MAX)）・初期3000=60%（既存の保存残量は変えない）。
   アプリを表示している間、タイマー使用時
   （サボらん中・休憩中・カウントダウン・予約準備 = body.working）
   以外は1秒で1ポイント減る。みまもり側も減る。
   閉じている間・裏に回っている間は減らない（1秒未満の端数は持ち越し）。
   勝手な回復はなし。回復は「広告を見てチャージ」+600=+12%（10分ぶん）。
   0になったら強制ダイアログ（広告を見る／有料プラン（近日開放）、「あとで」はなし）。
   ただしサボらん中・休憩中・カウントダウン・予約準備中と、ログイン前・初回案内中は出さない。
   保存は localStorage "mimamoru-tokens" に JSON
   { v:2, value, carryMs, updatedAt }。旧100制（vなし）は100倍して移行。 */
const TOKEN_MAX = 50000;
const TOKEN_BASE = 5000; // 100%の基準
const TOKEN_INITIAL = 3000;
const TOKEN_AD_REWARD = 600;
const TOKEN_MS_PER = 1000;
function loadTokenState() {
  const now = Date.now();
  let st = null;
  try {
    const raw = localStorage.getItem("mimamoru-tokens");
    if (raw != null) {
      const parsed = JSON.parse(raw);
      st = (typeof parsed === "number") ? { value: parsed } : parsed;
    }
  } catch (e) { st = null; }
  if (!st || typeof st !== "object") {
    return { v: 2, value: TOKEN_INITIAL, carryMs: 0, updatedAt: now };
  }
  let value = Math.floor(Number(st.value));
  if (!isFinite(value)) value = TOKEN_MAX;
  if (st.v !== 2) {
    // 旧100制からの移行: 残量の割合を保って100倍する
    value = Math.max(0, Math.min(100, value)) * 100;
  }
  value = Math.max(0, Math.min(TOKEN_MAX, value));
  let carryMs = Math.floor(Number(st.carryMs));
  if (!isFinite(carryMs) || carryMs < 0) carryMs = 0;
  carryMs = carryMs % TOKEN_MS_PER;
  return { v: 2, value, carryMs, updatedAt: now };
}
let tokenState = loadTokenState();
let tokenLastCheck = Date.now();
let tokenLastSave = 0;
function saveTokenState() {
  tokenState.updatedAt = Date.now();
  tokenLastSave = tokenState.updatedAt;
  try { localStorage.setItem("mimamoru-tokens", JSON.stringify(tokenState)); } catch (e) { /* 保存できなくても表示は続ける */ }
}
function renderTokens() {
  const count = $("token-count");
  const bar = $("token-bar");
  const fill = $("token-bar-fill");
  if (count) count.textContent = tokenState.value >= TOKEN_MAX ? '1000%(MAX)' : `${Math.floor((tokenState.value / TOKEN_BASE) * 100)}%`;
  if (bar) bar.setAttribute("aria-valuenow", String(tokenState.value));
  if (fill) fill.style.width = `${Math.min(100, (tokenState.value / TOKEN_BASE) * 100)}%`;
  const adBtn = $("btn-token-ad");
  if (adBtn) adBtn.disabled = tokenState.value >= TOKEN_MAX;
}
/* countTime を省略すると「表示中かつタイマー使用時でない」ときだけ減らす。
   裏に回る瞬間（visibilitychange）は直前まで表示していたので true を渡す。 */
function tokenTick(now, countTime) {
  if (typeof now !== "number") now = Date.now();
  let elapsed = now - tokenLastCheck;
  tokenLastCheck = now;
  if (elapsed < 0) elapsed = 0;
  let changed = false;
  // ログイン前はトークンの概念がないので減らさない（ログイン後に「?」で案内を見直す時は減る）
  const tokenActive = !!currentUser && !!myProfile;
  const counting = tokenActive && ((countTime !== undefined)
    ? countTime
    : (!document.hidden && !document.body.classList.contains("working")));
  if (counting && elapsed > 0) {
    // 睡眠・フリーズ明けにまとめて減らないよう、1回で数えるのは最大5秒まで
    tokenState.carryMs += Math.min(elapsed, 5000);
    while (tokenState.carryMs >= TOKEN_MS_PER) {
      tokenState.carryMs -= TOKEN_MS_PER;
      if (tokenState.value > 0) { tokenState.value--; changed = true; }
      // 0の間は借金を作らない（回復したらそのまま使える）
    }
  }
  if (changed) renderTokens();
  if (changed || now - tokenLastSave >= 15000) saveTokenState();
  maybeShowTokenZeroDialog();
}
saveTokenState();
renderTokens();
setInterval(() => tokenTick(Date.now()), 1000);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    // 裏に回る直前までの表示時間を数えてから保存する
    tokenTick(Date.now(), !document.body.classList.contains("working"));
    saveTokenState();
  } else {
    // 裏にいた時間は数えない
    tokenLastCheck = Date.now();
    renderTokens();
    maybeShowTokenZeroDialog();
  }
});
window.addEventListener("pagehide", () => {
  tokenTick(Date.now(), !document.body.classList.contains("working"));
  saveTokenState();
});
/* 広告チャージ: アプリ版はAdMobリワードを最後まで見た時だけ+600。
   web版は実際の広告がないので押すと+600（仮）。有料は準備中トースト */
const ADMOB_REWARD_UNIT_ID = "ca-app-pub-2730936218969824/4122968326";
let adMobReady = null;
let adWatching = false;
function chargeTokens() {
  tokenState.value = Math.min(TOKEN_MAX, tokenState.value + TOKEN_AD_REWARD);
  renderTokens();
  saveTokenState();
  const head = document.querySelector(".token-head");
  if (head) {
    const el = document.createElement("span");
    el.className = "token-plus";
    el.textContent = "+12%✨";
    head.appendChild(el);
    setTimeout(() => el.remove(), 1600);
  }
  showToast("トークン +12%");
}
async function watchAdAndCharge() {
  const cap = window.Capacitor;
  const isNative = !!(cap && cap.isNativePlatform && cap.isNativePlatform());
  if (!isNative) { chargeTokens(); return true; }
  const admob = cap.Plugins && cap.Plugins.AdMob;
  if (!admob) { showToast("広告を読み込めませんでした"); return false; }
  if (adWatching) return false;
  adWatching = true;
  const adBtn = $("btn-token-ad");
  if (adBtn) { adBtn.disabled = true; adBtn.textContent = "広告を読み込み中…"; }
  try {
    if (!adMobReady) {
      adMobReady = (async () => {
        try {
          const consent = await admob.requestConsentInfo();
          if (consent && consent.isConsentFormAvailable && consent.status === "REQUIRED") {
            await admob.showConsentForm();
          }
        } catch (e) { /* 同意取得に失敗しても初期化は試す */ }
        await admob.initialize();
      })();
    }
    await adMobReady;
    let earned = false;
    const handles = [];
    handles.push(await admob.addListener("onRewardedVideoAdReward", () => { earned = true; }));
    const dismissed = new Promise((resolve) => {
      admob.addListener("onRewardedVideoAdDismissed", () => resolve()).then((h) => handles.push(h)).catch(() => resolve());
      setTimeout(resolve, 180000);
    });
    await admob.prepareRewardVideoAd({ adId: ADMOB_REWARD_UNIT_ID });
    const showResult = admob.showRewardVideoAd().then((r) => { if (r) earned = true; }).catch(() => {});
    await Promise.race([dismissed, showResult.then(() => new Promise((r) => setTimeout(r, 3000)))]);
    handles.forEach((h) => h && h.remove && h.remove());
    if (earned) { chargeTokens(); return true; }
    showToast("広告を最後まで見るとチャージされます");
    return false;
  } catch (e) {
    adMobReady = null;
    showToast("広告を読み込めませんでした");
    return false;
  } finally {
    adWatching = false;
    const adBtn = $("btn-token-ad");
    if (adBtn) { adBtn.textContent = "広告を見てチャージ"; }
    renderTokens();
  }
}
$("btn-token-ad")?.addEventListener("click", watchAdAndCharge);
$("btn-token-plan")?.addEventListener("click", () => showToast("準備中"));

/* トークン0の強制ダイアログ（家計簿と同じ形。「あとで」はなし）。
   判定は tokenTick（1秒ごと）と裏から戻った時に行うので、
   0になった瞬間・0のまま開いた時・後回し条件が解けた時に出る。
   後回し条件:
   - ログイン前（開始・ログイン・プロフィール作成画面、招待リンクで来た人も含む）
   - 初回案内表示中
   - サボらん中・休憩中・開始カウントダウン・予約準備中（body.working。
     0のまま予約が発火したら、開いていたダイアログを閉じてタイマーを開始させ、
     終わったあとにまた出す）
   - 終了音・点滅中（body.flashing）
   - 他のモーダル表示中（自前入力モーダル・タスク完了）。
     標準の confirm/prompt/alert 表示中はJS自体が止まるので、閉じた次の判定で出る
   - 裏に回っている間（戻った時に出す） */
let tokenZeroOverlay = null;
function tokenZeroBlocked() {
  if (!currentUser || !myProfile) return true;
  if (document.hidden) return true;
  if (document.body.classList.contains("working")) return true;
  if (document.body.classList.contains("flashing")) return true;
  if (!$("onboarding").classList.contains("hidden")) return true;
  if (!$("done-modal").classList.contains("hidden")) return true;
  if (document.querySelector(".modal-overlay:not(.token-zero-overlay)")) return true;
  return false;
}
function closeTokenZeroDialog() {
  if (tokenZeroOverlay) { tokenZeroOverlay.remove(); tokenZeroOverlay = null; }
}
function maybeShowTokenZeroDialog() {
  if (tokenState.value > 0 || tokenZeroBlocked()) {
    // 回復した／作業中に入った等で条件が変わったら、開いていても閉じる
    closeTokenZeroDialog();
    return;
  }
  if (tokenZeroOverlay) return; // 二重表示防止
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay token-zero-overlay";
  overlay.innerHTML = `
    <div class="modal-box" role="alertdialog" aria-modal="true">
      <p class="modal-title">トークンがなくなりました。広告を見るとトークンが回復します</p>
      <div class="modal-btns">
        <button type="button" class="modal-cancel">有料プラン（近日開放）</button>
        <button type="button" class="modal-ok">広告を見る</button>
      </div>
    </div>`;
  overlay.querySelector(".modal-ok").addEventListener("click", async () => {
    if (await watchAdAndCharge()) closeTokenZeroDialog();
  });
  overlay.querySelector(".modal-cancel").addEventListener("click", () => {
    showToast("準備中"); // 有料は近日公開なのでダイアログはそのまま
  });
  // 背景タップ・Escapeでは閉じない（強制）
  document.body.appendChild(overlay);
  tokenZeroOverlay = overlay;
}
/* 別タブでチャージされたら残量を取り直し、ダイアログも閉じる（二重チャージ防止） */
window.addEventListener("storage", (e) => {
  if (e.key !== "mimamoru-tokens") return;
  tokenState = loadTokenState();
  renderTokens();
  maybeShowTokenZeroDialog();
});
$("btn-dev-apps")?.addEventListener("click", () => {
  $("dev-apps-card").classList.remove("hidden");
  setSettingsListHidden(true);
  $("settings-drawer").scrollTop = 0;
});
$("btn-dev-apps-back")?.addEventListener("click", () => {
  $("dev-apps-card").classList.add("hidden");
  setSettingsListHidden(false);
});
/* ---------- /トークン ---------- */
function openSettingsDrawer() {
  if (!currentUser || !myProfile) return;
  if (document.body.classList.contains("working")) return;
  if (drawerCloseTimer) { clearTimeout(drawerCloseTimer); drawerCloseTimer = null; }
  $("view-settings").classList.remove("hidden");
  $("settings-backdrop").classList.remove("hidden");
  $("settings-drawer").setAttribute("aria-hidden", "false");
  document.body.classList.add("drawer-open");
  tokenTick(Date.now());
  renderTokens();
  scrollThemeColorSelectedIntoView();
}
function closeSettingsDrawer(immediate) {
  document.body.classList.remove("drawer-open");
  $("settings-backdrop").classList.add("hidden");
  $("settings-drawer").setAttribute("aria-hidden", "true");
  const hide = () => {
    $("view-settings").classList.add("hidden");
    $("preset-edit-card").classList.add("hidden");
    $("eval-edit-card").classList.add("hidden");
    $("goal-edit-card")?.classList.add("hidden");
    $("privacy-card").classList.add("hidden");
    $("dev-apps-card")?.classList.add("hidden");
    setSettingsListHidden(false);
    drawerCloseTimer = null;
  };
  if (immediate) { if (drawerCloseTimer) clearTimeout(drawerCloseTimer); hide(); }
  else { if (drawerCloseTimer) clearTimeout(drawerCloseTimer); drawerCloseTimer = setTimeout(hide, 300); }
}
$("btn-settings-open").addEventListener("click", openSettingsDrawer);
$("btn-settings-close").addEventListener("click", () => closeSettingsDrawer(false));
$("settings-backdrop").addEventListener("click", () => closeSettingsDrawer(false));
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (tokenZeroOverlay) return; // トークン0ダイアログはEscapeでも閉じない
  if (!$("onboarding").classList.contains("hidden")) { closeOnboarding(); return; }
  if (document.body.classList.contains("drawer-open")) closeSettingsDrawer(false);
});
$("btn-privacy").addEventListener("click", () => {
  $("privacy-card").classList.remove("hidden");
  setSettingsListHidden(true);
  $("settings-drawer").scrollTop = 0;
});
$("btn-privacy-back").addEventListener("click", () => {
  $("privacy-card").classList.add("hidden");
  setSettingsListHidden(false);
});

/* ---------- 初回案内（5ページ） ----------
   初回起動時だけ自動表示（mimamoru-onboarding-seen）。
   招待リンクで来た人は邪魔しない（自動表示しない・既読にもしない）。
   設定ドロワーの ? からいつでも開き直せる。 */
const ONBOARDING_SEEN_KEY = "mimamoru-onboarding-seen";
let onboardingIndex = 0;
function onboardingPageCount() {
  return document.querySelectorAll("#onboarding-track .onboarding-page").length;
}
function syncOnboarding() {
  const last = onboardingIndex >= onboardingPageCount() - 1;
  document.querySelectorAll("#onboarding-dots .onboarding-dot").forEach((d, i) => {
    d.classList.toggle("active", i === onboardingIndex);
    d.setAttribute("aria-selected", i === onboardingIndex ? "true" : "false");
  });
  $("btn-onboarding-next").textContent = last ? "はじめる" : "つぎへ";
  const pn = $("onboarding-page-num"); if (pn) pn.textContent = String(onboardingIndex + 1).padStart(2, "0");
  $("btn-onboarding-skip").classList.toggle("invisible", last);
}
function goOnboardingPage(i, smooth) {
  const track = $("onboarding-track");
  onboardingIndex = Math.max(0, Math.min(onboardingPageCount() - 1, i));
  track.scrollTo({ left: onboardingIndex * track.clientWidth, behavior: smooth ? "smooth" : "auto" });
  syncOnboarding();
}
function openOnboarding() {
  $("onboarding").classList.remove("hidden");
  document.body.classList.add("onboarding-open");
  goOnboardingPage(0, false);
}
function closeOnboarding() {
  $("onboarding").classList.add("hidden");
  document.body.classList.remove("onboarding-open");
  try { localStorage.setItem(ONBOARDING_SEEN_KEY, "1"); } catch (e) { /* 保存できなくても閉じる */ }
}
(function buildOnboardingDots() {
  const dots = $("onboarding-dots");
  for (let i = 0; i < onboardingPageCount(); i++) {
    const d = document.createElement("button");
    d.type = "button";
    d.className = "onboarding-dot";
    d.setAttribute("role", "tab");
    d.setAttribute("aria-label", `${i + 1}ページ目`);
    d.addEventListener("click", () => goOnboardingPage(i, true));
    dots.appendChild(d);
  }
  syncOnboarding();
})();
$("onboarding-track").addEventListener("scroll", () => {
  const track = $("onboarding-track");
  if (!track.clientWidth) return;
  const i = Math.round(track.scrollLeft / track.clientWidth);
  if (i !== onboardingIndex) { onboardingIndex = i; syncOnboarding(); }
}, { passive: true });
$("btn-onboarding-next").addEventListener("click", () => {
  if (onboardingIndex >= onboardingPageCount() - 1) closeOnboarding();
  else goOnboardingPage(onboardingIndex + 1, true);
});
$("btn-onboarding-skip").addEventListener("click", closeOnboarding);
$("btn-help-open").addEventListener("click", openOnboarding);
/* 初回起動（未ログイン・招待リンクなし・未読）のときだけ自動で出す。
   既存ユーザーはログイン済みなので出ない。 */
function maybeShowOnboarding(inviteAtLoad) {
  if (inviteAtLoad || currentUser) return;
  let seen = null;
  try { seen = localStorage.getItem(ONBOARDING_SEEN_KEY); } catch (e) { seen = null; }
  if (!seen) openOnboarding();
}


/* ---------- テーマカラー（全体のアクセント色） ----------
   タイマーカラーと同じ12色・同じ並び。役割ごとに端末保存
   （mimamoru-theme-color-performer / -supervisor）。
   初期値はサボらん=ピンク、みまもり=水色。
   style.css の --theme 系変数を body のインラインで差し替える
   （body.role-sup の変数より優先させるため documentElement ではなく body）。
   注意: ダーク切替の applyTheme(theme) とは別物。名前を混同しないこと。 */
const THEME_COLORS = [
  { id: "red",    name: "赤",       main: "#ef4444", rgb: "239,68,68",   soft: "#f87171", text: "#dc2626", bright: "#f87171", pale: "#fee2e2", paleBorder: "#fca5a5", tintRgb: "239,68,68",   on: "#ffffff", onSoft: "#ffffff", border: "#dc2626" },
  { id: "orange", name: "オレンジ", main: "#f97316", rgb: "249,115,22",  soft: "#fb923c", text: "#ea580c", bright: "#fb923c", pale: "#ffedd5", paleBorder: "#fdba74", tintRgb: "249,115,22",  on: "#ffffff", onSoft: "#ffffff", border: "#ea580c" },
  { id: "yellow", name: "黄",       main: "#eab308", rgb: "234,179,8",   soft: "#facc15", text: "#a16207", bright: "#facc15", pale: "#fef9c3", paleBorder: "#fde047", tintRgb: "234,179,8",   on: "#ffffff", onSoft: "#ffffff", border: "#ca8a04" },
  { id: "pink",   name: "ピンク",   main: "#ec4899", rgb: "236,72,153",  soft: "#f693bf", text: "#db2777", bright: "#f472b6", pale: "#fce7f3", paleBorder: "#f9a8d4", tintRgb: "236,72,153",  on: "#ffffff", onSoft: "#ffffff", border: "#db2777" },
  { id: "navy",   name: "ネイビー", main: "#1e40af", rgb: "30,64,175",   soft: "#3b82f6", text: "#1e40af", bright: "#60a5fa", pale: "#dbeafe", paleBorder: "#93c5fd", tintRgb: "30,64,175",   on: "#ffffff", onSoft: "#ffffff", border: "#1e3a8a" },
  { id: "sky",    name: "水色",     main: "#38bdf8", rgb: "56,189,248",  soft: "#7dd3fc", text: "#0284c7", bright: "#38bdf8", pale: "#e0f2fe", paleBorder: "#7dd3fc", tintRgb: "56,189,248",  on: "#ffffff", onSoft: "#ffffff", border: "#0284c7" },
  { id: "purple", name: "紫",       main: "#a855f7", rgb: "168,85,247",  soft: "#c084fc", text: "#9333ea", bright: "#c084fc", pale: "#f3e8ff", paleBorder: "#d8b4fe", tintRgb: "168,85,247",  on: "#ffffff", onSoft: "#ffffff", border: "#9333ea" },
  { id: "green",  name: "緑",       main: "#16a34a", rgb: "22,163,74",   soft: "#4ade80", text: "#15803d", bright: "#4ade80", pale: "#dcfce7", paleBorder: "#86efac", tintRgb: "22,163,74",   on: "#ffffff", onSoft: "#ffffff", border: "#15803d" },
  { id: "lime",   name: "ライム",   main: "#84cc16", rgb: "132,204,22",  soft: "#a3e635", text: "#4d7c0f", bright: "#a3e635", pale: "#ecfccb", paleBorder: "#bef264", tintRgb: "132,204,22",  on: "#ffffff", onSoft: "#ffffff", border: "#65a30d" },
  { id: "mint",   name: "ミント",   main: "#2dd4bf", rgb: "45,212,191",  soft: "#5eead4", text: "#0f766e", bright: "#5eead4", pale: "#ccfbf1", paleBorder: "#5eead4", tintRgb: "45,212,191",  on: "#ffffff", onSoft: "#ffffff", border: "#14b8a6" },
  { id: "black",  name: "黒",       main: "#262626", rgb: "38,38,38",    soft: "#737373", text: "#262626", bright: "#a3a3a3", pale: "#e5e5e5", paleBorder: "#a3a3a3", tintRgb: "115,115,115", on: "#ffffff", onSoft: "#ffffff", border: "#737373" },
  { id: "white",  name: "白",       main: "#f8fafc", rgb: "248,250,252", soft: "#f8fafc", text: "#475569", bright: "#f8fafc", pale: "#f1f5f9", paleBorder: "#cbd5e1", tintRgb: "148,163,184", on: "#111827", onSoft: "#111827", border: "#94a3b8" },
];
function themeColorById(id) { return THEME_COLORS.find((t) => t.id === id) || null; }
function currentThemeColor() {
  if (myProfile) {
    const saved = themeColorById(localStorage.getItem("mimamoru-theme-color-" + myProfile.role));
    if (saved) return saved;
    return themeColorById(myProfile.role === "supervisor" ? "sky" : "pink");
  }
  // ログイン前は最後に使った色（なければピンク）
  return themeColorById(localStorage.getItem("mimamoru-theme-color")) || themeColorById("pink");
}
function applyThemeColor() {
  const t = currentThemeColor();
  const st = document.body.style;
  st.setProperty("--theme", t.main);
  st.setProperty("--theme-rgb", t.rgb);
  st.setProperty("--theme-soft", t.soft);
  st.setProperty("--theme-text", t.text);
  st.setProperty("--theme-bright", t.bright);
  st.setProperty("--theme-pale", t.pale);
  st.setProperty("--theme-pale-border", t.paleBorder);
  st.setProperty("--theme-tint-rgb", t.tintRgb);
  st.setProperty("--theme-on", t.on);
  st.setProperty("--theme-on-soft", t.onSoft);
  st.setProperty("--theme-border", t.border);
  if (myProfile) localStorage.setItem("mimamoru-theme-color", t.id);
  document.querySelectorAll("#theme-color-dots .theme-color-dot").forEach((b) =>
    b.classList.toggle("selected", b.dataset.themeColor === t.id));
}
function renderThemeColorDots() {
  const box = $("theme-color-dots");
  if (!box || box.children.length) return;
  box.innerHTML = THEME_COLORS.map((t) =>
    `<button type="button" class="theme-color-dot" data-theme-color="${t.id}" style="--dot:${t.main}" aria-label="テーマカラー ${esc(t.name)}"><i></i></button>`).join("");
  box.querySelectorAll(".theme-color-dot").forEach((b) =>
    b.addEventListener("click", () => {
      if (myProfile) localStorage.setItem("mimamoru-theme-color-" + myProfile.role, b.dataset.themeColor);
      applyThemeColor();
    }));
}
/* 横スクロールの色ドットを、選択中の色が中央に見える位置まで寄せる */
function scrollThemeColorSelectedIntoView() {
  const box = $("theme-color-dots");
  const sel = box && box.querySelector(".theme-color-dot.selected");
  if (!box || !sel) return;
  const boxRect = box.getBoundingClientRect();
  const selRect = sel.getBoundingClientRect();
  box.scrollLeft += (selRect.left - boxRect.left) - (box.clientWidth - selRect.width) / 2;
}
renderThemeColorDots();
applyThemeColor();

/* ---------- 下部タブメニュー（タイマー/監視・履歴・統計・登録・予約） ---------- */
let currentTab = "timer";
const TAB_ICON_TIMER = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="13" r="8"/><path d="M12 9v4l3 2M9 2h6"/></svg>';
const TAB_ICON_LIVE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M2 12s3.5-6.5 10-6.5S22 12 22 12s-3.5 6.5-10 6.5S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>';

function applyTab() {
  if (!myProfile) return;
  applyThemeColor();
  const performer = myProfile.role === "performer";
  document.body.classList.toggle("role-sup", !performer);
  $("tab-first-label").textContent = performer ? "タイマー" : "監視";
  $("tab-first-icon").innerHTML = performer ? TAB_ICON_TIMER : TAB_ICON_LIVE;
  $("role-switch-note").textContent = (performer ? "みまもりになる" : "サボらんになる") + " ›";
  $("rename-note").textContent = myProfile.display_name + " ›";
  // 設定はドロワーへ移動済み。予約は両役割共通（みまもり側は相手を選んで予約）
  if (currentTab === "settings") currentTab = "timer";
  $("view-performer").classList.toggle("hidden", currentTab === "motibe" || currentTab === "reserve" || !performer);
  $("view-supervisor").classList.toggle("hidden", currentTab === "motibe" || currentTab === "reserve" || performer);
  $("view-motibe").classList.toggle("hidden", currentTab !== "motibe");
  $("view-reserve").classList.toggle("hidden", currentTab !== "reserve");
  if (currentTab === "motibe") loadMotibe();
  if (currentTab === "reserve") {
    openReservePanel();
    renderReserveTargetSelect();
    renderReserveList();
    if (performer) fetchServerReservations();
    else fetchSupReservations();
  }
  const panels = performer
    ? { timer: "panel-perf-timer", history: "panel-perf-history", pair: "panel-perf-pair" }
    : { timer: "panel-sup-live", history: "panel-sup-history", pair: "panel-sup-pair" };
  for (const [tab, id] of Object.entries(panels)) {
    $(id).classList.toggle("hidden", tab !== currentTab);
  }
  document.querySelectorAll("#tabbar .tab").forEach((t) =>
    t.classList.toggle("on", t.dataset.tab === currentTab));
  if (currentTab === "timer") document.querySelector('#tabbar .tab[data-tab="timer"]').classList.remove("alerting");
  syncSupWakeLock(); // 監視タブを離れたら解放、戻ったら対象がいる間だけ保持
}

document.querySelectorAll("#tabbar .tab").forEach((t) =>
  t.addEventListener("click", () => {
    if (document.body.classList.contains("working")) return; // 作業中・休憩中・カウントダウン中・予約準備中はタブを使えない
    currentTab = t.dataset.tab;
    applyTab();
    window.scrollTo({ top: 0 });
  }));

/* 設定タブの名前変更は名前ピルと同じ処理を使う */
$("btn-rename").addEventListener("click", () => $("account-label").click());

function fmtClock(sec) {
  sec = Math.max(0, Math.ceil(sec));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function fmtDateTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

const STATUS_LABEL = {
  running: "サボらん中",
  paused: "停止中",
  pending_approval: "承認待ち",
  approved: "完了",
  rejected: "差し戻し",
  abandoned: "中断",
};

/* タイマーの色（パレット）: セッションに記録され、履歴・実績にも色ドットとうっすら背景で表示する */
const ACCENT_PALETTE = ["#ef4444", "#f97316", "#eab308", "#ec4899", "#1e40af", "#38bdf8", "#a855f7", "#16a34a", "#84cc16", "#2dd4bf", "#262626", "#f8fafc"];
function sessionAccent(s) {
  return s && ACCENT_PALETTE.includes(s.accent_color) ? s.accent_color : null;
}
function colorDot(s) {
  const c = sessionAccent(s);
  return c ? `<span class="cdot" style="background:${c}"></span>` : "";
}
function colorTint(s) {
  const c = sessionAccent(s);
  return c ? ` style="--tint:${c}"` : "";
}

function badgeFor(status) {
  if (status === "running") return ""; // サボらん中バッジは出さない（停止中だけ）
  const cls = status === "approved" || status === "running" ? "good"
    : status === "rejected" || status === "abandoned" ? "bad" : "warn";
  return `<span class="badge ${cls}">${esc(STATUS_LABEL[status] || status)}</span>`;
}

function historyBadge(s) {
  if (!s || s.status === "approved") return "";
  return badgeFor(s.status);
}

const CYCLE_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 2.5 21 6.5l-4 4"/><path d="M3 12.5v-1a5 5 0 0 1 5-5h13"/><path d="m7 21.5-4-4 4-4"/><path d="M21 11.5v1a5 5 0 0 1-5 5H3"/></svg>';
function cycleBadge(s) {
  if (!s || s.mode !== "cycle") return "";
  return `<span class="badge cycle">${CYCLE_ICON}${s.set_index || "?"}/${s.total_sets || "?"}</span>`;
}
/* 履歴用: サイクルと分数を同じ楕円に（単発は分数だけの楕円） */
function historyPill(s, c) {
  const cyc = s.mode === "cycle" ? `${CYCLE_ICON}${s.set_index || "?"}/${s.total_sets || "?"} ` : "";
  return `<span class="badge cycle">${cyc}${historyMinutes(s, c)}</span>`;
}

/* 集中度ランク: 100点から減点（画面離脱 −5/回、完全離脱 −15/回、3分超えの一時停止 −5/回）
   S=100, A=95〜99, B=90〜94, C=85〜89, D=84以下。Sはレインボー */
const RANK_COLORS = { A: "#ef4444", B: "#f97316", C: "#16a34a", D: "#3b82f6" };
function rankColorOf(rank) {
  return RANK_COLORS[rank];
}
const EVAL_DEFAULT = { mode: "rank", hanamaru: 95, hidden: 5, gap: 15, pause: 3, longPause: 2, rankS: 100, rankA: 95, rankB: 90, rankC: 85 };
let evalSettings = { ...EVAL_DEFAULT };
function normalizeEval(s) {
  const out = { ...EVAL_DEFAULT };
  if (s && typeof s === "object") {
    if (["rank", "hanamaru", "none"].includes(s.mode)) out.mode = s.mode;
    else if (s.enabled === false) out.mode = "none";
    for (const k of Object.keys(EVAL_DEFAULT)) {
      if (k === "mode") continue;
      const v = Number(s[k]);
      if (Number.isFinite(v)) out[k] = Math.min(100, Math.max(0, Math.round(v)));
    }
  }
  return out;
}
function sessionScore(c) {
  let score = 100;
  if (c) {
    score -= evalSettings.hidden * (c.hidden || 0);
    score -= evalSettings.gap * (c.gap || 0);
    score -= evalSettings.pause * (c.pauses || 0);
    score -= evalSettings.longPause * (c.longPauses || 0);
  }
  return Math.max(0, score);
}
function scoreToRank(score) {
  return score >= evalSettings.rankS ? "S"
    : score >= evalSettings.rankA ? "A"
    : score >= evalSettings.rankB ? "B"
    : score >= evalSettings.rankC ? "C" : "D";
}
function scoreBreakdownText(c) {
  const parts = [];
  if (c) {
    if (c.hidden > 0) parts.push(`離脱${c.hidden}回 −${evalSettings.hidden * c.hidden}`);
    if (c.gap > 0) parts.push(`サボり${c.gap}回 −${evalSettings.gap * c.gap}`);
    if (c.pauses > 0) parts.push(`停止${c.pauses}回 −${evalSettings.pause * c.pauses}`);
    if (c.longPauses > 0) parts.push(`長い停止${c.longPauses}回 −${evalSettings.longPause * c.longPauses}`);
  }
  return parts.length ? `（${parts.join("・")}）` : "（減点なし）";
}
function rankBadgeHtml(s, c) {
  if (evalSettings.mode === "none") return "";
  if (!s || !["pending_approval", "approved", "rejected"].includes(s.status)) return "";
  const score = sessionScore(c);
  if (evalSettings.mode === "hanamaru") {
    return score >= evalSettings.hanamaru ? `<span class="hanamaru" data-score="${score}" data-breakdown="${scoreBreakdownText(c)}">💮</span> ` : "";
  }
  const rank = scoreToRank(score);
  if (rank === "S") return `<span class="rank-badge-svg" data-score="${score}" data-breakdown="${scoreBreakdownText(c)}"><svg width="24" height="24" viewBox="0 0 24 24"><defs><linearGradient id="rank-rainbow" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ef4444"/><stop offset="0.2" stop-color="#f97316"/><stop offset="0.4" stop-color="#eab308"/><stop offset="0.55" stop-color="#16a34a"/><stop offset="0.7" stop-color="#38bdf8"/><stop offset="0.85" stop-color="#a855f7"/><stop offset="1" stop-color="#ef4444"/></linearGradient></defs><circle cx="12" cy="12" r="10" fill="none" stroke="url(#rank-rainbow)" stroke-width="2"/><text x="12" y="15.5" text-anchor="middle" font-size="11" font-weight="700" fill="url(#rank-rainbow)">S</text></svg></span> `;
  const col = rankColorOf(rank);
  return `<span class="rank-badge" data-score="${score}" data-breakdown="${scoreBreakdownText(c)}" style="border-color:${col};color:${col}">${rank}</span> `;
}
/* 秒→「1分20秒」表記（離脱時間用） */
function fmtDurSec(sec) {
  sec = Math.round(sec || 0);
  if (sec < 60) return `${sec}秒`;
  const m = Math.floor(sec / 60);
  const rest = sec % 60;
  if (m < 60) return rest > 0 ? `${m}分${rest}秒` : `${m}分`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return rm > 0 ? `${h}時間${rm}分` : `${h}時間`;
}
/* 作業側の履歴行に出す離脱サマリー（例: 画面離脱 3回・1分20秒　完全離脱 1回・2分） */
function leaveSummaryHtml(c) {
  if (!c) return "";
  const parts = [];
  if (c.hidden > 0) parts.push(`<span class="ld-screen">離脱 ${c.hidden}回・${fmtDurSec(c.hiddenSec || 0)}</span>`);
  if (c.gap > 0) parts.push(`<span class="ld-full">サボり ${c.gap}回・${fmtDurSec(c.gapSec || 0)}</span>`);
  if (c.pauses > 0) parts.push(`<span class="ld-pause">停止 ${c.pauses}回</span>`);
  if (parts.length === 0) return "";
  return `<div class="row-leave">${parts.join("")}</div>`;
}
/* ランク計算用に events を集計する（作業側の履歴用）。離脱の合計秒数も数える */
function slot30(t) { const d = new Date(t); return d.getHours() * 2 + (d.getMinutes() >= 30 ? 1 : 0); }
async function fetchLeaveStats(sessionIds) {
  const stats = {};
  if (!sessionIds || sessionIds.length === 0) return stats;
  const { data: evs } = await sb.from("events")
    .select("session_id, type, detail, created_at")
    .in("session_id", sessionIds)
    .in("type", ["visibility_hidden", "visibility_visible", "gap_detected", "paused", "resumed"])
    .order("created_at", { ascending: true });
  const hiddenSince = {};
  const pauseSince = {};
  for (const e of evs || []) {
    const c = stats[e.session_id] || (stats[e.session_id] = { hidden: 0, hiddenSec: 0, gap: 0, gapSec: 0, pauses: 0, longPauses: 0 });
    if (e.type === "visibility_hidden") {
      if (!hiddenSince[e.session_id]) { c.hidden += 1; hiddenSince[e.session_id] = new Date(e.created_at).getTime(); }
    } else if (e.type === "visibility_visible") {
      if (hiddenSince[e.session_id]) {
        const sec = (new Date(e.created_at).getTime() - hiddenSince[e.session_id]) / 1000;
        if (sec > 30) {
          // 30秒超の離脱はサボり扱い（離脱からは移す）
          c.hidden -= 1; c.gap += 1; c.gapSec += sec; (c.gapHours = c.gapHours || []).push(slot30(hiddenSince[e.session_id]));
          c.lastSabotageAt = new Date(e.created_at).getTime();
        } else {
          c.hiddenSec += sec;
          (c.hiddenHours = c.hiddenHours || []).push(slot30(hiddenSince[e.session_id]));
        }
        delete hiddenSince[e.session_id];
      }
    } else if (e.type === "gap_detected") {
      // 直前の離脱をサボりに数え済みなら二重に数えない
      if (c.lastSabotageAt && new Date(e.created_at).getTime() - c.lastSabotageAt < 180000) continue;
      c.gap += 1;
      (c.gapHours = c.gapHours || []).push(slot30(e.created_at));
      const m = /約\s*(\d+)\s*秒/.exec(e.detail || "");
      if (m) c.gapSec += parseInt(m[1], 10);
    } else if (e.type === "paused") {
      c.pauses += 1;
      (c.pauseHours = c.pauseHours || []).push(slot30(e.created_at));
      pauseSince[e.session_id] = new Date(e.created_at).getTime();
    } else if (e.type === "resumed") {
      const p = pauseSince[e.session_id];
      if (p) {
        if ((new Date(e.created_at).getTime() - p) / 1000 > 180) { c.longPauses += 1; (c.longPauseHours = c.longPauseHours || []).push(slot30(p)); }
        delete pauseSince[e.session_id];
      }
    }
  }
  return stats;
}

/* ---------- 履歴の日付しぼり込み ---------- */
let perfHistDate = "";
let perfHistPage = 0;
let supHistDate = "";
function dayRange(dateStr) {
  const d0 = new Date(`${dateStr}T00:00:00`);
  const d1 = new Date(d0.getTime() + 24 * 60 * 60 * 1000);
  return { d0: d0.toISOString(), d1: d1.toISOString() };
}
/* ---------- 履歴カレンダー（月表示・日ごとの作業時間の合計つき） ----------
   数えるのは終わった記録（完了・中断）で、実際に作業した時間。
   中断した記録も、作業した分は合計に入る。進行中の分は終わってから加算される。 */
const COUNTED_STATUSES = ["pending_approval", "approved", "rejected", "abandoned"];
function workedSec(s) {
  const start = new Date(s.started_at).getTime();
  let end;
  if (s.status === "paused" && s.paused_at) end = new Date(s.paused_at).getTime();
  else if (s.ended_at) end = new Date(s.ended_at).getTime();
  else end = Date.now();
  return Math.max(0, (end - start) / 1000 - (s.pause_total_sec || 0));
}
/* サボった時間の引き算（共通）: 作業時間 −（離脱＋サボり）。0未満にはしない。
   c は fetchLeaveStats / みまもり側集計の { hiddenSec, gapSec }。
   30秒超の離脱は gapSec 側へ移し替え済みなので二重引きにはならない。
   戻り未記録の離脱と、detail の無い gap は秒数が分からないため引けない。 */
function leaveSecOf(c) {
  if (!c) return 0;
  return Math.max(0, (c.hiddenSec || 0) + (c.gapSec || 0));
}
function netWorkedSec(s, c) {
  return Math.max(0, workedSec(s) - leaveSecOf(c));
}
function fmtTotal(sec) {
  const m = Math.floor((sec || 0) / 60);
  if (m <= 0) return "";
  if (m < 60) return `${m}分`;
  const h = Math.floor(m / 60);
  const rest = m % 60;
  return rest ? `${h}時間${rest}分` : `${h}時間`;
}
function dayKeyLocal(iso) {
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
const calToday = new Date();
const calState = {
  perf: { y: calToday.getFullYear(), m: calToday.getMonth(), totals: {} },
  sup: { y: calToday.getFullYear(), m: calToday.getMonth(), totals: {} },
};
async function fetchMonthTotals(kind) {
  const st = calState[kind];
  const totals = {};
  const recent = {};
  const monthFrom = new Date(st.y, st.m, 1);
  const monthTo = new Date(st.y, st.m + 1, 1);
  // 今週の合計と連続日数のため、表示月と直近92日を1回の取得でまかなう
  const now = new Date();
  const recentFrom = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 92);
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const accumulate = (rows, leaveStats) => {
    for (const s of rows || []) {
      if (kind === "sup" && s.performer_id === currentUser.id) continue;
      if (kind === "sup" && supFilterPerformer && s.performer_id !== supFilterPerformer) continue;
      const k = dayKeyLocal(s.started_at);
      const t = new Date(s.started_at).getTime();
      const sec = netWorkedSec(s, leaveStats ? leaveStats[s.id] : null);
      if (t >= monthFrom.getTime() && t < monthTo.getTime()) totals[k] = (totals[k] || 0) + sec;
      if (t >= recentFrom.getTime()) recent[k] = (recent[k] || 0) + sec;
    }
  };
  const base = () => {
    let q = sb.from("sessions")
      .select("id, performer_id, started_at, ended_at, paused_at, status, pause_total_sec, performer_hidden_at")
      .in("status", COUNTED_STATUSES);
    if (kind === "perf") q = q.eq("performer_id", currentUser.id).is("performer_hidden_at", null);
    return q;
  };
  const from = monthFrom < recentFrom ? monthFrom : recentFrom;
  const to = monthTo > tomorrow ? monthTo : tomorrow;
  const { data } = await base().gte("started_at", from.toISOString()).lt("started_at", to.toISOString()).limit(1500);
  const leaveStats = {};
  const ids = (data || [])
    .filter((s) => !(kind === "sup" && s.performer_id === currentUser.id))
    .filter((s) => !(kind === "sup" && supFilterPerformer && s.performer_id !== supFilterPerformer))
    .map((s) => s.id).filter(Boolean);
  for (let i = 0; i < ids.length; i += 200) {
    Object.assign(leaveStats, await fetchLeaveStats(ids.slice(i, i + 200)));
  }
  accumulate(data, leaveStats);
  st.totals = totals;
  st.recent = recent;
  st.all = Object.assign({}, st.all, totals, recent);
}
/* 今週（日曜はじまり、カレンダーの並びに合わせる）の合計と連続日数。
   今日まだ記録がなくても昨日まで続いていれば連続は途切れない扱い。 */
function weekStartDow() {
  return localStorage.getItem("mimamoru-week-start") === "1" ? 1 : 0;
}
function weekStartDate(today) {
  const diff = (today.getDay() - weekStartDow() + 7) % 7;
  return new Date(today.getFullYear(), today.getMonth(), today.getDate() - diff);
}
function weekAndStreak(st) {
  const recent = st.recent || {};
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  let weekSec = 0;
  for (let i = 0; i < 7; i++) {
    const ws = weekStartDate(today);
    const d = new Date(ws.getFullYear(), ws.getMonth(), ws.getDate() + i);
    weekSec += recent[dayKeyLocal(d.toISOString())] || 0;
  }
  let streak = 0;
  let cursor = (recent[dayKeyLocal(today.toISOString())] || 0) > 0
    ? today
    : new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  while ((recent[dayKeyLocal(cursor.toISOString())] || 0) > 0 && streak < 92) {
    streak += 1;
    cursor = new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate() - 1);
  }
  return { weekSec, streak };
}
function renderCalendar(kind) {
  const st = calState[kind];
  const selected = kind === "perf" ? perfHistDate : supHistDate;
  $("cal-title-" + kind).textContent = `${st.y}年${st.m + 1}月`;
  const dowNames = ["日", "月", "火", "水", "木", "金", "土"];
  const headEl = $("cal-weekhead-" + kind);
  if (headEl) {
    headEl.innerHTML = Array.from({ length: 7 }, (_, i) => {
      const dow = (weekStartDow() + i) % 7;
      return `<span class="${dow === 0 ? "sun" : dow === 6 ? "sat" : ""}">${dowNames[dow]}</span>`;
    }).join("");
  }
  const firstDow = (new Date(st.y, st.m, 1).getDay() - weekStartDow() + 7) % 7;
  const daysInMonth = new Date(st.y, st.m + 1, 0).getDate();
  const todayKey = dayKeyLocal(new Date().toISOString());
  let html = "";
  for (let i = 0; i < firstDow; i++) html += '<div class="cal-cell empty"></div>';
  for (let d = 1; d <= daysInMonth; d++) {
    const key = `${st.y}-${String(st.m + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    const dow = new Date(st.y, st.m, d).getDay();
    html += `<button type="button" class="cal-cell${key === todayKey ? " today" : ""}${key === selected ? " selected" : ""}" data-calday-${kind}="${key}"><span class="cal-num${dow === 0 ? " sun" : dow === 6 ? " sat" : ""}">${d}</span><span class="cal-sum">${fmtTotal(st.totals[key] || 0)}</span></button>`;
  }
  $("cal-days-" + kind).innerHTML = html;
  // 合計ラベル: 日を選んでいればその日の合計、選んでいなければ表示中の月の合計
  if (selected) {
    $("cal-today-" + kind).textContent = `${parseInt(selected.slice(8), 10)}日の合計: ${fmtTotal((st.all || {})[selected] || 0) || "0分"}`;
  } else {
    const monthSec = Object.values(st.totals || {}).reduce((sum, v) => sum + v, 0);
    $("cal-today-" + kind).textContent = `${st.m + 1}月の合計: ${fmtTotal(monthSec) || "0分"}`;
  }
  document.querySelectorAll(`[data-calday-${kind}]`).forEach((el) => {
    el.addEventListener("click", async () => {
      const key = el.getAttribute(`data-calday-${kind}`);
      if (kind === "perf") {
        perfHistDate = perfHistDate === key ? "" : key;
        perfHistPage = 0;
        $("hist-all-perf").classList.toggle("hidden", !perfHistDate);
        await loadPerformer();
      } else {
        supHistDate = supHistDate === key ? "" : key;
        supHistPage = 0;
        $("hist-all-sup").classList.toggle("hidden", !supHistDate);
        await loadSupervisor();
      }
    });
  });
}
async function refreshCalendar(kind) {
  try {
    await fetchMonthTotals(kind);
    renderCalendar(kind);
  } catch (e) { console.warn("calendar failed:", e); }
}
for (const kind of ["perf", "sup"]) {
  document.querySelectorAll(`[data-calnav-${kind}]`).forEach((el) => {
    el.addEventListener("click", async () => {
      const st = calState[kind];
      const d = new Date(st.y, st.m + parseInt(el.getAttribute(`data-calnav-${kind}`), 10), 1);
      st.y = d.getFullYear();
      st.m = d.getMonth();
      await refreshCalendar(kind);
    });
  });
}
$("hist-all-perf").addEventListener("click", async () => {
  perfHistDate = "";
  perfHistPage = 0;
  $("hist-all-perf").classList.add("hidden");
  await loadPerformer();
});
$("hist-all-sup").addEventListener("click", async () => {
  supHistDate = "";
  supHistPage = 0;
  $("hist-all-sup").classList.add("hidden");
  await loadSupervisor();
});

/* ---------- 起動 ---------- */

function isConfigured() {
  const c = window.POMODORO_CONFIG;
  return !!(c
    && typeof c.SUPABASE_URL === "string"
    && c.SUPABASE_URL.startsWith("https://")
    && !c.SUPABASE_URL.includes("xxxxxxxx")
    && typeof c.SUPABASE_ANON_KEY === "string"
    && c.SUPABASE_ANON_KEY.length > 20
    && !c.SUPABASE_ANON_KEY.includes("（"));
}

/* 招待リンク（?invite=コード）で開かれたら、コードを預かってURLから消す */
(function captureInvite() {
  const code = new URLSearchParams(location.search).get("invite");
  if (code) {
    sessionStorage.setItem("mimamoru-invite", code.trim());
    history.replaceState(null, "", location.pathname);
  }
})();

async function init() {
  if (!isConfigured()) {
    showOnly("view-unconfigured");
    return;
  }
  sb = window.supabase.createClient(
    window.POMODORO_CONFIG.SUPABASE_URL,
    window.POMODORO_CONFIG.SUPABASE_ANON_KEY
  );

  const inviteAtLoad = !!sessionStorage.getItem("mimamoru-invite");
  const { data } = await sb.auth.getSession();
  currentUser = data.session ? data.session.user : null;
  sb.auth.onAuthStateChange((_event, session) => {
    currentUser = session ? session.user : null;
    refresh();
  });
  await refresh();
  document.getElementById("loading")?.classList.add("done");
  maybeShowOnboarding(inviteAtLoad);
}

async function refresh() {
  if (!sb) return;
  if (!currentUser) {
    myProfile = null;
    showOnly(window.__preferLogin ? "view-auth" : "view-start");
    return;
  }
  const { data, error } = await sb.from("profiles")
    .select("*").eq("id", currentUser.id).maybeSingle();
  if (error) {
    console.error(error);
    showOnly("view-auth");
    $("auth-error").textContent = `プロフィールの取得に失敗しました: ${error.message}`;
    return;
  }
  myProfile = data;
  // 招待リンクのコードがあれば、みまもる人として自動でペア登録する
  const pendingInvite = sessionStorage.getItem("mimamoru-invite");
  if (pendingInvite && myProfile) {
    sessionStorage.removeItem("mimamoru-invite");
    if (myProfile.role === "supervisor") {
      const { error: cErr } = await sb.rpc("claim_pair_invite", { p_invite_code: pendingInvite });
      alert(cErr ? `ペア登録できませんでした: ${cErr.message}` : "ペア登録しました。");
    } else {
      alert("この招待リンクはみまもる人用です。役割をみまもる人に変更すると使えます（リンクはもう一度開いてください）。");
    }
  }
  if (myProfile) {
    evalSettings = normalizeEval(myProfile.eval_settings);
    $("btn-eval-edit").classList.toggle("hidden", myProfile.role !== "supervisor");
    $("btn-preset-edit").classList.toggle("hidden", myProfile.role !== "performer");
    $("btn-goal-edit")?.classList.toggle("hidden", myProfile.role !== "performer");
  }
  $("btn-link-email").classList.toggle("hidden", !currentUser.is_anonymous);
  // ログインなし（匿名）はログアウトすると戻れないので、ボタン自体を出さない
  $("btn-signout").classList.toggle("hidden", !!currentUser.is_anonymous);
  $("btn-switch-account").classList.toggle("hidden", !currentUser.is_anonymous);
  if (!myProfile) {
    showOnly("view-profile");
    return;
  }
  $("account-label").textContent = `${myProfile.display_name} - ${myProfile.role === "performer" ? "サボらん" : "みまもり"}`;
  $("account-label").classList.toggle("role-perf", myProfile.role === "performer");
  $("account-label").classList.toggle("role-sup", myProfile.role !== "performer");
  if (myProfile.role === "performer") {
    showOnly("view-performer");
    applyTab();
    await loadPerformer();
    fetchServerReservations(); // サーバー予約を取り込む（旧・端末保存分はここで移行）
  } else {
    showOnly("view-supervisor");
    applyTab();
    await loadSupervisor();
    subscribeRealtime();
  }
}

/* ---------- 認証 / プロフィール ---------- */

/* ログインなしではじめる（匿名アカウント＋名前・役割登録） */
let startRole = sessionStorage.getItem("mimamoru-invite") ? "supervisor" : "performer";
if (startRole === "supervisor") {
  document.querySelectorAll("[data-startrole]").forEach((x) =>
    x.classList.toggle("active", x.dataset.startrole === "supervisor"));
  $("invite-banner").classList.remove("hidden");
}
document.querySelectorAll("[data-startrole]").forEach((b) => {
  b.addEventListener("click", () => {
    startRole = b.dataset.startrole;
    document.querySelectorAll("[data-startrole]").forEach((x) =>
      x.classList.toggle("active", x === b));
  });
});

/* 文字数制限: オーバーした時だけ赤枠＋小さな警告（説明文は増やさない） */
function charLen(s) { return [...s].length; }
function attachLimit(input, max) {
  const warn = document.createElement("span");
  warn.className = "limit-warn hidden";
  warn.textContent = `${max}文字までです`;
  input.after(warn);
  const check = () => {
    const over = charLen(input.value.trim()) > max;
    input.classList.toggle("over-limit", over);
    warn.classList.toggle("hidden", !over);
    return !over;
  };
  input.addEventListener("input", check);
  check();
  return check;
}
attachLimit($("start-name"), 10);
attachLimit($("profile-name"), 10);
attachLimit($("task-name"), 20);
/* 自前モーダル入力（入力中に文字数警告を出すため。標準promptでは出せない） */
function promptModal(title, initial, max) {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "modal-overlay";
    overlay.innerHTML = `
      <div class="modal-box" role="dialog" aria-modal="true">
        <p class="modal-title"></p>
        <input type="text" class="modal-input">
        <div class="modal-btns">
          <button type="button" class="modal-cancel">キャンセル</button>
          <button type="button" class="modal-ok">OK</button>
        </div>
      </div>`;
    overlay.querySelector(".modal-title").textContent = title;
    const input = overlay.querySelector(".modal-input");
    const okBtn = overlay.querySelector(".modal-ok");
    input.value = initial || "";
    document.body.appendChild(overlay);
    const check = attachLimit(input, max);
    const sync = () => { okBtn.disabled = !check(); };
    input.addEventListener("input", sync);
    sync();
    const close = (v) => { overlay.remove(); resolve(v); };
    okBtn.addEventListener("click", () => close(input.value));
    overlay.querySelector(".modal-cancel").addEventListener("click", () => close(null));
    overlay.addEventListener("click", (e) => { if (e.target === overlay) close(null); });
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !okBtn.disabled) close(input.value);
      if (e.key === "Escape") close(null);
    });
    setTimeout(() => { input.focus(); input.select(); }, 50);
  });
}

$("btn-show-login").addEventListener("click", () => showOnly("view-auth"));
$("btn-show-start").addEventListener("click", () => showOnly("view-start"));
$("btn-start-anon").addEventListener("click", async () => {
  $("anon-error").textContent = "";
  const name = $("start-name").value.trim();
  if (!name) { $("anon-error").textContent = "名前を入力してください。"; return; }
  if (charLen(name) > 10) { $("anon-error").textContent = "名前は10文字までです。"; return; }
  $("btn-start-anon").disabled = true;
  try {
    const { data, error } = await sb.auth.signInAnonymously();
    if (error) throw error;
    const { error: pErr } = await sb.from("profiles").insert({
      id: data.user.id,
      display_name: name,
      role: startRole,
    });
    if (pErr) throw pErr;
    currentUser = data.user;
    await refresh();
  } catch (e) {
    $("anon-error").textContent = `はじめられませんでした: ${e.message}`;
  } finally {
    $("btn-start-anon").disabled = false;
  }
});

/* 引き継ぎ用メール設定（匿名アカウントを通常アカウント化） */
$("btn-link-email").addEventListener("click", async () => {
  const email = window.prompt("引き継ぎ用のメールアドレスを入力してください");
  if (!email) return;
  const password = window.prompt("パスワードを設定してください（6文字以上）");
  if (!password) return;
  const { error } = await sb.auth.updateUser({ email: email.trim(), password });
  if (error) { alert(`設定できませんでした: ${error.message}`); return; }
  alert("設定しました。確認メールが届いた場合はリンクを開いてください。次からはそのメールとパスワードでログインできます。");
});

/* 既存アカウントへの切替（匿名アカウントを離れてメールログインへ） */
$("btn-switch-account").addEventListener("click", async () => {
  const ok = window.confirm(
    "このアカウントには戻れなくなります。\nアカウントを切り替えますか？"
  );
  if (!ok) return;
  window.__preferLogin = true;
  await sb.auth.signOut();
  showOnly("view-auth");
});

$("btn-signin").addEventListener("click", async () => {
  $("auth-error").textContent = "";
  const { error } = await sb.auth.signInWithPassword({
    email: $("auth-email").value.trim(),
    password: $("auth-password").value,
  });
  if (error) $("auth-error").textContent = `ログインできませんでした: ${error.message}`;
});

$("btn-signup").addEventListener("click", async () => {
  $("auth-error").textContent = "";
  const { error } = await sb.auth.signUp({
    email: $("auth-email").value.trim(),
    password: $("auth-password").value,
  });
  if (error) {
    $("auth-error").textContent = `登録できませんでした: ${error.message}`;
  } else {
    $("auth-error").textContent = "登録しました。確認メールが届いた場合はリンクを開いてからログインしてください。";
  }
});

$("btn-role").addEventListener("click", async (e) => {
  e.preventDefault();
  if (!myProfile) return;
  const next = myProfile.role === "performer" ? "supervisor" : "performer";
  const nextLabel = next === "performer" ? "サボらん" : "みまもり";
  if (!window.confirm(`役割を「${nextLabel}」に変更しますか？\nペアは解除されず休止状態になります。役割を戻すと自動で復活します。`)) return;
  const { error } = await sb.rpc("change_role", { p_new_role: next });
  if (error) { alert(`役割を変更できませんでした: ${error.message}`); return; }
  location.reload();
});

$("account-label").addEventListener("click", async () => {
  if (!currentUser || !myProfile) return;
  const name = await promptModal("新しい表示名を入力してください", myProfile.display_name, 10);
  if (name === null) return;
  const trimmed = name.trim();
  if (!trimmed) { alert("表示名を入力してください。"); return; }
  if (charLen(trimmed) > 10) { alert("名前は10文字までです。"); return; }
  if (trimmed === myProfile.display_name) return;
  const { error } = await sb.from("profiles").update({ display_name: trimmed }).eq("id", currentUser.id);
  if (error) { alert(`名前を変更できませんでした: ${error.message}`); return; }
  await refresh();
});

$("btn-signout").addEventListener("click", async (e) => {
  e.preventDefault();
  if (currentUser && currentUser.is_anonymous) {
    if (!window.confirm("ログインなしのアカウントです。ログアウトすると、このアカウントには二度と入れなくなります（ペア・履歴も引き継げません）。\nそれでもログアウトしますか？")) return;
  } else if (!window.confirm("ログアウトしますか？")) {
    return;
  }
  currentTab = "timer";
  stopTimers();
  supLiveActive = false;
  supWakeLockWanted = false;
  await releaseWakeLock();
  if (realtimeChannel) { sb.removeChannel(realtimeChannel); realtimeChannel = null; }
  await sb.auth.signOut();
});

$("btn-save-profile").addEventListener("click", async () => {
  $("profile-error").textContent = "";
  const name = $("profile-name").value.trim();
  if (!name) { $("profile-error").textContent = "表示名を入力してください。"; return; }
  if (charLen(name) > 10) { $("profile-error").textContent = "表示名は10文字までです。"; return; }
  const { error } = await sb.from("profiles").insert({
    id: currentUser.id,
    display_name: name,
    role: $("profile-role").value,
  });
  if (error) { $("profile-error").textContent = error.message; return; }
  await refresh();
});

/* ---------- サボらん人: ペア・履歴 ---------- */

function attachRemovePairButtons(box) {
  box.querySelectorAll("[data-remove-pair]").forEach((b) => {
    b.addEventListener("click", () => removePair(b.dataset.removePair, b.dataset.name));
  });
}

async function removePair(pairId, name) {
  if (!window.confirm(`${name}さんとのペアを解除しますか？\n解除すると、その招待コードも無効になります。`)) return;
  const { error } = await sb.rpc("remove_pair", { p_pair_id: pairId });
  if (error) { alert(`解除できませんでした: ${error.message}`); return; }
  await refresh();
}

async function profileName(id) {
  if (!id) return "（未接続）";
  const { data } = await sb.from("profiles").select("display_name").eq("id", id).maybeSingle();
  return data ? data.display_name : "（不明）";
}

async function profileRole(id) {
  if (!id) return null;
  const { data } = await sb.from("profiles").select("role").eq("id", id).maybeSingle();
  return data ? data.role : null;
}

async function loadPerformer() {
  updateWorkingMode();
  // ペア状態
  const { data: pairs } = await sb.from("pairs")
    .select("*").eq("performer_id", currentUser.id).order("created_at", { ascending: false });
  const list = $("pair-list-performer");
  let listHtml = "";
  let watched = false;
  const watcherNames = [];
  let pendingCode = "";
  for (const p of pairs || []) {
    if (p.supervisor_id) {
      const name = await profileName(p.supervisor_id);
      const role = await profileRole(p.supervisor_id);
      if (role === "supervisor") {
        watched = true;
        if (p.is_main) watcherNames.unshift(name);
        else watcherNames.push(name);
        const mainBadge = p.is_main ? '<span class="badge main">メイン</span> ' : "";
        listHtml += `<div class="row" data-main-pair="${p.id}" data-name="${esc(name)}" data-is-main="${p.is_main ? 1 : 0}"><span class="pair-name">${esc(name)}</span><span class="pair-badges">${mainBadge}<span class="badge good">接続</span> <button type="button" class="mini" data-remove-pair="${p.id}" data-name="${esc(name)}">解除</button></span></div>`;
        if (p.is_main) {
          const { data: mp } = await sb.from("profiles").select("eval_settings").eq("id", p.supervisor_id).maybeSingle();
          evalSettings = normalizeEval(mp && mp.eval_settings);
        }
      } else {
        listHtml += `<div class="row"><span class="pair-name">${esc(name)}</span><span class="pair-badges"><span class="badge warn">休止</span> <button type="button" class="mini" data-remove-pair="${p.id}" data-name="${esc(name)}">解除</button></span></div>`;
      }
    } else {
      if (!pendingCode) pendingCode = p.invite_code;
      listHtml += `<div class="row"><span>招待コード発行済み</span><span class="badge warn">みまもる人の参加待ち</span></div>`;
    }
  }
  list.innerHTML = listHtml ? `<h3 class="pair-head">みまもる人</h3>${listHtml}` : "";
  inviteCode = pendingCode;
  renderInvite();
  attachRemovePairButtons(list);
  attachLongPressMain(list);
  $("watch-dot").classList.toggle("on", watched);
  $("watch-text").textContent = watched ? `${watcherNames.join(" & ")}みまもり中` : "みまもり: 未接続";

  // 進行中セッションの復元（ページを開き直したとき）
  if (!currentSession) {
    const { data: active } = await sb.from("sessions")
      .select("*").eq("performer_id", currentUser.id)
      .in("status", ["running", "paused"])
      .order("started_at", { ascending: false }).limit(1);
    if (active && active.length > 0) setCurrentSession(active[0]);
  }

  // 休憩中の復元（ページを開き直したとき）
  if (!currentSession) {
    const cyc = loadCycle();
    if (cyc && cyc.phase === "break") showBreak();
  }

  // 履歴（「隠す」にした記録は出さない。記録自体はサーバーに残り、みまもる人には見える）
  let hq = sb.from("sessions")
    .select("*").eq("performer_id", currentUser.id)
    .is("performer_hidden_at", null)
    .order("started_at", { ascending: false });
  if (perfHistDate) {
    const { d0, d1 } = dayRange(perfHistDate);
    hq = hq.gte("started_at", d0).lt("started_at", d1).limit(100);
  } else {
    hq = hq.limit(100);
  }
  const { data: hist } = await hq;
  const box = $("history-performer");
  if (hist && hist.length > 0) {
    const rankStats = await fetchLeaveStats(hist.map((s) => s.id));
    const pages = Math.ceil(hist.length / 10);
    if (perfHistPage >= pages) perfHistPage = pages - 1;
    if (perfHistPage < 0) perfHistPage = 0;
    const pageItems = hist.slice(perfHistPage * 10, perfHistPage * 10 + 10);
    box.innerHTML = pageItems.map((s) => `
      <div class="hist-item tinted" data-hist-perf="${s.id}"${colorTint(s)}>
        <div class="row oneline">
          <span class="h-date">${esc(fmtDateTime(s.started_at))}</span>
          <span class="h-task">${esc(s.task_name)}</span>
          <span class="h-right">${historyPill(s, rankStats[s.id])}${historyBadge(s)}${rankBadgeHtml(s, rankStats[s.id])}</span>
        </div>
        ${leaveSummaryHtml(rankStats[s.id])}
      </div>`).join("");
    if (pages > 1) {
      box.innerHTML += `<div class="pager"><button type="button" class="mini" data-perf-page="-1"${perfHistPage === 0 ? " disabled" : ""}>前へ</button><span class="muted">${perfHistPage + 1} / ${pages}</span><button type="button" class="mini" data-perf-page="1"${perfHistPage >= pages - 1 ? " disabled" : ""}>次へ</button></div>`;
      box.querySelectorAll("[data-perf-page]").forEach((b) => b.addEventListener("click", async () => {
        perfHistPage += Number(b.dataset.perfPage);
        await loadPerformer();
      }));
    }
    const abandonedCount = hist.filter((s) => s.status === "abandoned").length;
    if (abandonedCount > 0) {
      box.innerHTML += `<div class="pager"><span class="muted">中断の記録 ${abandonedCount}件</span><button type="button" class="mini" id="btn-hide-abandoned-perf">中断を全部隠す</button></div>`;
      $("btn-hide-abandoned-perf").addEventListener("click", async () => {
        if (!window.confirm("中断の記録を全部隠しますか？（みまもる人の画面には残ります）")) return;
        const { error } = await sb.rpc("hide_abandoned_sessions_as_performer");
        if (error) { alert(`隠せませんでした: ${error.message}`); return; }
        await loadPerformer();
      });
    }
    attachLongPressHide(box);
  } else {
    box.innerHTML = perfHistDate
      ? '<p class="muted">この日の記録はありません。</p>'
      : '<p class="muted">まだ記録がありません。</p>';
  }
  await refreshCalendar("perf");
}

let inviteCode = "";
let inviteShown = false;

function renderInvite() {
  if (!inviteCode) inviteShown = false;
  $("invite-code").textContent = inviteShown ? inviteCode : "";
  $("btn-invite").textContent = inviteShown ? "招待コードを隠す" : "招待コードを表示";
}

$("btn-invite").addEventListener("click", async () => {
  if (inviteShown) { inviteShown = false; renderInvite(); return; }
  if (!inviteCode) {
    const { data, error } = await sb.rpc("create_pair_invite");
    if (error) { alert(`招待コードを発行できませんでした: ${error.message}`); return; }
    inviteCode = data;
  }
  inviteShown = true;
  renderInvite();
  await loadPerformer();
});

$("btn-invite-link").addEventListener("click", async () => {
  if (!inviteCode) {
    const { data, error } = await sb.rpc("create_pair_invite");
    if (error) { alert(`招待リンクを作れませんでした: ${error.message}`); return; }
    inviteCode = data;
    renderInvite();
    await loadPerformer();
  }
  const url = `https://aralechan0523jp.github.io/sukiyaki-games/mimamoru/?invite=${inviteCode}`;
  const text = `みまもりサボらんタイマーの招待リンクです。開いて名前を入れると、みまもりペアが成立します。\n${url}`;
  if (navigator.share) {
    try { await navigator.share({ text }); } catch (e) { /* キャンセル時は何もしない */ }
  } else if (navigator.clipboard) {
    await navigator.clipboard.writeText(text);
    alert("招待リンクをコピーしました。LINEなどで送ってください。");
  } else {
    window.prompt("この招待リンクをコピーして送ってください", url);
  }
});

/* ---------- サボらん人: タイマー ---------- */

/* 終了時の音（Web Audioで合成、音源ファイルなし。種類は端末に保存） */
let audioCtx = null;
function createAudio() {
  try { audioCtx = new (window.AudioContext || window.webkitAudioContext)(); }
  catch (e) { audioCtx = null; }
}
function ensureAudio() {
  if (!audioCtx) createAudio();
  if (audioCtx && audioCtx.state === "suspended") audioCtx.resume();
}
document.addEventListener("pointerdown", ensureAudio);
document.addEventListener("touchend", ensureAudio);
document.addEventListener("visibilitychange", () => { if (!document.hidden) ensureAudio(); });

/* 音のパターン定義（freq, 開始秒, 長さ, 波形, 音量） */
const SOUND_SEQS = {
  chime: { tones: [[880, 0, 0.35, "sine", 0.22], [659.25, 0.22, 0.4, "sine", 0.22], [880, 0.6, 0.35, "sine", 0.22], [659.25, 0.82, 0.4, "sine", 0.22]], sweeps: [] },
  bell: { tones: [[1567.98, 0, 0.5, "triangle", 0.2], [2093, 0, 0.3, "sine", 0.06], [1567.98, 0.35, 0.5, "triangle", 0.2], [2093, 0.35, 0.3, "sine", 0.06], [1567.98, 0.7, 0.5, "triangle", 0.2], [2093, 0.7, 0.3, "sine", 0.06]], sweeps: [] },
  alert: { tones: [[1046.5, 0, 0.12, "square", 0.12], [1046.5, 0.18, 0.12, "square", 0.12], [1046.5, 0.36, 0.12, "square", 0.12], [1046.5, 0.55, 0.12, "square", 0.12], [1046.5, 0.73, 0.12, "square", 0.12], [1046.5, 0.91, 0.12, "square", 0.12], [1046.5, 1.1, 0.12, "square", 0.12], [1046.5, 1.28, 0.12, "square", 0.12], [1046.5, 1.46, 0.12, "square", 0.12]], sweeps: [] },
  bird: { tones: [], sweeps: [[2800, 3400, 0, 0.09, 0.15], [2800, 3400, 0.16, 0.09, 0.15], [2600, 3300, 0.36, 0.1, 0.15], [2900, 3500, 0.55, 0.12, 0.15]] },
  micro: { tones: [[1900, 0, 0.09, "sine", 0.2], [1900, 0.25, 0.09, "sine", 0.2], [1900, 0.5, 0.09, "sine", 0.2], [1900, 0.8, 0.5, "sine", 0.2]], sweeps: [] },
  melody: { tones: [[523.25, 0, 0.22, "sine", 0.22], [659.26, 0.16, 0.22, "sine", 0.22], [783.99, 0.32, 0.22, "sine", 0.22], [659.26, 0.48, 0.22, "sine", 0.22], [880, 0.64, 0.22, "sine", 0.22], [783.99, 0.8, 0.5, "sine", 0.22]], sweeps: [] },
};

/* パターンを WAV 化する（<audio> で鳴らす用） */
const wavUrlCache = {};
function soundWavUrl(kind) {
  if (wavUrlCache[kind]) return wavUrlCache[kind];
  const seq = SOUND_SEQS[kind];
  if (!seq) return null;
  const SR = 22050;
  let total = 0.1;
  for (const t of seq.tones) total = Math.max(total, t[1] + t[2] + 0.05);
  for (const s of seq.sweeps) total = Math.max(total, s[2] + s[3] + 0.05);
  const n = Math.floor(SR * total);
  const data = new Float32Array(n);
  const env = (lt, dur, vol) => lt < 0.02 ? vol * (lt / 0.02) : vol * Math.pow(0.0001 / vol, (lt - 0.02) / Math.max(dur - 0.02, 0.01));
  const waveVal = (type, f, lt) => {
    const ph = (f * lt) % 1;
    if (type === "square") return ph < 0.5 ? 1 : -1;
    if (type === "triangle") return 2 * Math.abs(2 * (ph - Math.floor(ph + 0.5))) - 1;
    return Math.sin(2 * Math.PI * f * lt);
  };
  for (const [f, st, dur, type, vol] of seq.tones) {
    const from = Math.max(0, Math.floor(st * SR));
    const to = Math.min(n, Math.floor((st + dur) * SR));
    for (let i = from; i < to; i++) { const lt = i / SR - st; data[i] += waveVal(type, f, lt) * env(lt, dur, vol); }
  }
  for (const [f1, f2, st, dur, vol] of seq.sweeps) {
    const from = Math.max(0, Math.floor(st * SR));
    const to = Math.min(n, Math.floor((st + dur) * SR));
    for (let i = from; i < to; i++) { const lt = i / SR - st; data[i] += Math.sin(2 * Math.PI * (f1 * lt + (f2 - f1) * lt * lt / (2 * dur))) * env(lt, dur, vol); }
  }
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const wstr = (off, s) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
  wstr(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); wstr(8, "WAVE"); wstr(12, "fmt ");
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, SR, true); v.setUint32(28, SR * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  wstr(36, "data"); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, data[i])) * 32767, true);
  const url = URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
  wavUrlCache[kind] = url;
  return url;
}

const loopWavCache = {};
/* チカチカ中ループ再生用: 約30秒の音声に、終了音を（長さ＋2.5秒）間隔で繰り返し入れたもの */
function soundLoopWavUrl(kind) {
  if (loopWavCache[kind]) return loopWavCache[kind];
  const seq = SOUND_SEQS[kind];
  if (!seq) return null;
  const SR = 22050;
  const dur = soundDurationSec(kind);
  const step = dur + 2.5;
  const total = 30;
  const n = Math.floor(SR * total);
  const data = new Float32Array(n);
  const env = (lt, d, vol) => lt < 0.02 ? vol * (lt / 0.02) : vol * Math.pow(0.0001 / vol, (lt - 0.02) / Math.max(d - 0.02, 0.01));
  const waveVal = (type, f, lt) => {
    const ph = (f * lt) % 1;
    if (type === "square") return ph < 0.5 ? 1 : -1;
    if (type === "triangle") return 2 * Math.abs(2 * (ph - Math.floor(ph + 0.5))) - 1;
    return Math.sin(2 * Math.PI * f * lt);
  };
  for (let off = 0; off + dur <= total; off += step) {
    for (const [f, st, d, type, vol] of seq.tones) {
      const from = Math.max(0, Math.floor((off + st) * SR));
      const to = Math.min(n, Math.floor((off + st + d) * SR));
      for (let i = from; i < to; i++) { const lt = i / SR - off - st; data[i] += waveVal(type, f, lt) * env(lt, d, vol); }
    }
    for (const [f1, f2, st, d, vol] of seq.sweeps) {
      const from = Math.max(0, Math.floor((off + st) * SR));
      const to = Math.min(n, Math.floor((off + st + d) * SR));
      for (let i = from; i < to; i++) { const lt = i / SR - off - st; data[i] += Math.sin(2 * Math.PI * (f1 * lt + (f2 - f1) * lt * lt / (2 * d))) * env(lt, d, vol); }
    }
  }
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const wstr = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  wstr(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); wstr(8, "WAVE"); wstr(12, "fmt ");
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, SR, true); v.setUint32(28, SR * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  wstr(36, "data"); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, data[i])) * 32767, true);
  const url = URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
  loopWavCache[kind] = url;
  return url;
}

/* iOS対策: タップのタイミングで無音を一瞬再生し、<audio> の再生ロックを解除しておく。
   解除済みの要素なら、タイマー終了のような「タップなし」のタイミングでも鳴らせる。 */
let endAudioEl = null;
let audioPrimed = false;
function silentWavUrl() {
  const SR = 22050, n = Math.floor(SR * 0.05);
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const wstr = (off, s) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
  wstr(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); wstr(8, "WAVE"); wstr(12, "fmt ");
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, SR, true); v.setUint32(28, SR * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  wstr(36, "data"); v.setUint32(40, n * 2, true);
  return URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
}
function primeAudio() {
  ensureAudio();
  if (audioPrimed) return;
  if (!endAudioEl) endAudioEl = new Audio();
  endAudioEl.src = silentWavUrl();
  endAudioEl.play().then(() => { audioPrimed = true; endAudioEl.pause(); }).catch(() => {});
}
document.addEventListener("pointerdown", primeAudio);
document.addEventListener("touchend", primeAudio);

function tone(freq, start, dur, type, vol) {
  const t0 = audioCtx.currentTime + start;
  const osc = audioCtx.createOscillator();
  const gain = audioCtx.createGain();
  osc.type = type;
  osc.frequency.value = freq;
  gain.gain.setValueAtTime(0.0001, t0);
  gain.gain.exponentialRampToValueAtTime(vol, t0 + 0.02);
  gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  osc.connect(gain);
  gain.connect(audioCtx.destination);
  osc.start(t0);
  osc.stop(t0 + dur + 0.05);
}

function sweep(f1, f2, start, dur, vol) {
  const t0 = audioCtx.currentTime + start;
  const osc = audioCtx.createOscillator();
  const gain = audioCtx.createGain();
  osc.type = "sine";
  osc.frequency.setValueAtTime(f1, t0);
  osc.frequency.exponentialRampToValueAtTime(f2, t0 + dur);
  gain.gain.setValueAtTime(0.0001, t0);
  gain.gain.exponentialRampToValueAtTime(vol, t0 + 0.02);
  gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  osc.connect(gain);
  gain.connect(audioCtx.destination);
  osc.start(t0);
  osc.stop(t0 + dur + 0.05);
}

async function playEndSound() {
  const kind = localStorage.getItem("pomodoro-sound") || "chime";
  if (kind === "off") return;
  // まず <audio> 再生（タイマー終了のようなタップなしのタイミングでも鳴りやすい）
  try {
    if (!endAudioEl) endAudioEl = new Audio();
    const url = soundWavUrl(kind);
    if (url) {
      endAudioEl.loop = false;
      if (endAudioEl.src !== url) endAudioEl.src = url;
      endAudioEl.currentTime = 0;
      await endAudioEl.play();
      audioPrimed = true;
      return;
    }
  } catch (e) { /* Web Audioへフォールバック */ }
  // フォールバック: Web Audio
  if (!audioCtx) createAudio();
  if (!audioCtx) return;
  try { await audioCtx.resume(); } catch (e) { /* 復帰できない場合は下で作り直す */ }
  if (audioCtx.state !== "running") {
    // ホーム画面から戻った後など、iPhoneが音の仕組みを止めたまま復帰させない時は作り直す
    try { await audioCtx.close(); } catch (e) { /* noop */ }
    audioCtx = null;
    createAudio();
    if (!audioCtx) return;
    try { await audioCtx.resume(); } catch (e) { /* noop */ }
    if (audioCtx.state !== "running") return;
  }
  const seq = SOUND_SEQS[kind];
  if (!seq) return;
  for (const [f, st, dur, type, vol] of seq.tones) tone(f, st, dur, type, vol);
  for (const [f1, f2, st, dur, vol] of seq.sweeps) sweep(f1, f2, st, dur, vol);
}

/* 時間到達時の背景点滅（中身はそのまま見える）。点滅の開始と同時に音も鳴らす */
let flashSoundTimer = null;
let flashDismissed = false;
let flashDismissedAt = null; // 終了音をタップで止めた時刻（自動進行を15秒後に早める判定用）
let flashSoundGen = 0; // 止めた後に遅れて鳴り始める競合を防ぐ世代番号
/* 終了後の自動進行の締切: 通常は終了時刻+待ち時間。
   終了音をタップで止めたら、止めた時刻+15秒と通常の締切の早い方にする
   （残り15秒未満で止めた場合は通常の締切のまま延びない）。
   止めた時刻が終了時刻より大きく前なら、前の回の記録として無視する。 */
function overdueDeadlineMs(endMs, waitMs) {
  const deadline = endMs + waitMs;
  if (!flashDismissed || !flashDismissedAt) return deadline;
  if (flashDismissedAt < endMs - 1000) return deadline;
  return Math.min(deadline, flashDismissedAt + 15000);
}
/* 終了音1回分の長さ（秒） */
function soundDurationSec(kind) {
  const seq = SOUND_SEQS[kind];
  if (!seq) return 0;
  let end = 0;
  for (const t of seq.tones) end = Math.max(end, t[1] + t[2]);
  for (const s of seq.sweeps) end = Math.max(end, s[2] + s[3]);
  return end;
}

function startFlash() {
  // タップで止めた後は、同じ到達・終了の間は再開しない（タイマーの定期描画で呼ばれ続けても鳴らさない）
  if (flashDismissed) return;
  if (!document.body.classList.contains("flashing")) {
    playFlashSound();
  }
  document.body.classList.add("flashing");
}

/* 終了音を止めるまで鳴らし続ける: 繰り返し入りの音声をループ再生する（再生し直しがiOSで不安定なための対策） */
async function playFlashSound() {
  const kind = localStorage.getItem("pomodoro-sound") || "chime";
  if (kind === "off" || !SOUND_SEQS[kind]) return;
  const gen = ++flashSoundGen;
  try {
    if (!endAudioEl) endAudioEl = new Audio();
    const url = soundLoopWavUrl(kind);
    if (url) {
      if (endAudioEl.src !== url) endAudioEl.src = url;
      endAudioEl.loop = true;
      endAudioEl.currentTime = 0;
      await endAudioEl.play();
      if (gen !== flashSoundGen) {
        // 鳴り始める前にタップ等で止められていたら、遅れて始まった再生を止める
        endAudioEl.loop = false;
        try { endAudioEl.pause(); } catch (e) { /* noop */ }
        return;
      }
      audioPrimed = true;
      return;
    }
  } catch (e) { /* フォールバックへ */ }
  if (endAudioEl) endAudioEl.loop = false;
  playEndSound();
  clearInterval(flashSoundTimer);
  flashSoundTimer = setInterval(() => playEndSound(), (soundDurationSec(kind) + 2.5) * 1000);
}
function stopFlash() {
  flashSoundGen++;
  document.body.classList.remove("flashing");
  clearInterval(flashSoundTimer);
  flashSoundTimer = null;
  if (endAudioEl) { endAudioEl.loop = false; try { endAudioEl.pause(); } catch (e) { /* noop */ } }
}
/* チカチカ中は、画面のどこかをタップしても音とチカチカを止められる */
document.addEventListener("pointerdown", () => {
  if (document.body.classList.contains("flashing")
      || (endAudioEl && endAudioEl.loop && !endAudioEl.paused)) {
    flashDismissed = true;
    flashDismissedAt = Date.now();
    stopFlash();
  }
});

/* サイクル状態（25分集中＋5分休憩 ×4、最後は長休憩）端末に保存して再読込に耐える */
function loadCycle() {
  try { return JSON.parse(localStorage.getItem("pomodoro-cycle") || "null"); }
  catch (e) { return null; }
}
function saveCycle(c) {
  if (c) localStorage.setItem("pomodoro-cycle", JSON.stringify(c));
  else localStorage.removeItem("pomodoro-cycle");
}

/* サイクル全体の終了予定をサーバーへ記録する（cycle_states）。
   休憩中・残りセット分も含めた終了予定を残すことで、みまもりが
   次セット以降と重なる予約を作れないようにする。送信失敗で
   タイマーは止めない（軽く再送するだけ）。終了予定を過ぎた記録は
   読む側で無視されるので、アプリを消しても自然に無効になる。 */
function cyclePlannedEndMs(cyc, nowMs) {
  if (!cyc) return null;
  const focus = Number(cyc.focusMin) || 25;
  const brk = Number(cyc.breakMin) || 5;
  const longBreak = Number(cyc.longBreak) || 15;
  if (!(focus > 0) || !(brk > 0) || !(longBreak > 0)) return null;
  const total = cyc.single ? 1 : Math.min(6, Math.max(1, parseInt(cyc.totalSets, 10) || 4));
  const setIndex = Math.min(total, Math.max(1, parseInt(cyc.setIndex, 10) || 1));
  if (cyc.phase === "break") {
    const breakEndsAt = Number(cyc.breakEndsAt);
    if (!Number.isFinite(breakEndsAt)) return null;
    if (cyc.breakIsLong) return breakEndsAt;
    const remainingSets = total - setIndex;
    if (remainingSets <= 0) return breakEndsAt;
    return breakEndsAt
      + (remainingSets * focus + (remainingSets - 1) * brk + longBreak) * 60000;
  }
  // 集中フェーズは「今のセットが始まった時点」で呼ぶ前提
  const setsLeft = total - setIndex + 1;
  return nowMs + (setsLeft * focus + (setsLeft - 1) * brk + longBreak) * 60000;
}
function sendCycleState(endsAtMs) {
  if (!sb || !currentUser) return;
  const delays = [500, 2000];
  const send = (attempt) => {
    let result;
    try {
      result = sb.rpc("set_cycle_state", {
        p_ends_at: endsAtMs == null ? null : new Date(endsAtMs).toISOString(),
      });
    } catch (e) {
      result = Promise.reject(e);
    }
    Promise.resolve(result).then(({ error }) => {
      if (error && attempt < delays.length) setTimeout(() => send(attempt + 1), delays[attempt]);
    }).catch(() => {
      if (attempt < delays.length) setTimeout(() => send(attempt + 1), delays[attempt]);
    });
  };
  send(0);
}
function recordCycleState() {
  const endsAtMs = cyclePlannedEndMs(loadCycle(), Date.now());
  if (endsAtMs != null) sendCycleState(endsAtMs);
}
function clearCycleState() {
  sendCycleState(null);
}

/* 経過/目標の表示（例: 10/15分）。一時停止に加え、離脱＋サボりの時間も引く */
function historyMinutes(s, c) {
  if (["approved", "pending_approval", "rejected"].includes(s.status)) {
    return `${Math.floor(netWorkedSec(s, c) / 60)}分`;
  }
  return progressText(s, c);
}

function progressText(s, c) {
  return `${Math.floor(netWorkedSec(s, c) / 60)}/${s.target_minutes}分`;
}

function effectiveElapsedSec(s) {
  const start = new Date(s.started_at).getTime();
  if (s.status === "paused" && s.paused_at) {
    return Math.max(0, (new Date(s.paused_at).getTime() - start) / 1000 - s.pause_total_sec);
  }
  return Math.max(0, (Date.now() - start) / 1000 - s.pause_total_sec);
}

function fmtEndTime(ts) {
  const d = new Date(ts);
  return `${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;
}
function renderTimer() {
  if (!currentSession) return;
  const s = currentSession;
  const elapsed = effectiveElapsedSec(s);
  const total = s.target_minutes * 60;
  const remaining = total - elapsed;
  const progress = Math.min(1, elapsed / total);

  $("timer-text").textContent = remaining > 0 ? fmtClock(remaining) : "00:00";
  $("timer-end").textContent = remaining > 0
    ? `${fmtEndTime(Date.now() + remaining * 1000)} 終了予定` : "";
  $("timer-task").textContent = `${s.task_name} / 目標 ${s.target_minutes}分`;
  const ring = $("ring-prog");
  ring.style.strokeDashoffset = String(CIRCUMFERENCE * (1 - progress));
  ring.classList.toggle("running", s.status === "running");

  $("btn-pause").classList.toggle("hidden", s.status !== "running");
  // 時間到達後に一時停止は意味がないので押せなくする（中断は、完了が通らない時の逃げ道として残す）
  $("btn-pause").disabled = remaining <= 0;
  $("btn-resume").classList.toggle("hidden", s.status !== "paused");
  $("btn-finish").disabled = remaining > 0;
  $("timer-status").textContent =
    s.status === "paused" ? `停止中（これまで ${s.pause_count} 回）`
    : remaining > 0 ? ""
    : "目標時間に到達しました。1分超過で自動で休憩に入ります。";

  const cyc = loadCycle();
  $("cycle-info").textContent = cyc
    ? `サイクル: セット ${cyc.setIndex} / ${cyc.totalSets || 4}`
    : "";
  $("btn-finish").textContent = cyc ? `${cyc.setIndex}セット目終了` : "完了する";
  // 到達したらボタンを押すまで画面を点滅させる（一時停止中は除く）
  if (remaining > 0) { flashDismissed = false; flashDismissedAt = null; }
  if (remaining <= 0 && s.status === "running") { startFlash(); scheduleAutoAdvance("btn-finish"); maybeAutoFinishOverdueTimer(s, remaining); }
  else if (s.status !== "running") stopFlash();
  // 画面を暗くしない仕組み（Wake Lock）が外れていたら取り直す
  // ※ここの else で stopFlash() を呼ぶと、開始したばかりの点滅・音が即止まってしまう
  if (s.status === "running" && (!wakeLock || wakeLock.released)) requestWakeLock();
}

/* 作業中（セッション進行中・休憩中）は集中モード: 下のカードとログアウトを隠し、役割切替・名前変更を無効化する */
function updateWorkingMode() {
  const cyc = loadCycle();
  const working = !!currentSession || !!(cyc && cyc.phase === "break") || !!window.__countingDown || !!window.__reservePrep;
  document.body.classList.toggle("working", working);
  $("account-label").disabled = working;
  $("tabbar").classList.toggle("disabled", working);
  if (working && currentTab !== "timer") { currentTab = "timer"; applyTab(); }
  requestAnimationFrame(updateScrollLock);
}

/* 作業中で画面に収まっているときはスクロールを固定する（収まらないときは通常通りスクロール可） */
function viewportHeight() {
  return (window.visualViewport && window.visualViewport.height) || window.innerHeight;
}
function updateScrollLock() {
  const working = document.body.classList.contains("working");
  const fits = document.documentElement.scrollHeight <= viewportHeight() + 1;
  const lock = working && fits;
  // 固定する前に先頭へ戻す（ずれたスクロール位置のまま overflow:hidden にすると戻せなくなる）
  if (lock && window.scrollY !== 0) window.scrollTo(0, 0);
  document.body.classList.toggle("locked", lock);
}

/* iPhone（特にホーム画面アプリ）では回転後にスクロール位置・表示領域が古い向きのまま残り、
   上部が見えなくなってスクロールもできず、タップ位置までずれることがある。
   向きが変わったらレイアウトが落ち着くまで数回、スクロール位置を正しい範囲へ補正する。 */
let lastOrientation = window.innerWidth >= window.innerHeight ? "landscape" : "portrait";
let rotateFixTimers = [];
function clampScrollPosition() {
  // レイアウト再計算を強制してから測る
  void document.documentElement.offsetHeight;
  const maxY = Math.max(0, document.documentElement.scrollHeight - viewportHeight());
  const y = window.scrollY;
  const vvOffset = window.visualViewport ? window.visualViewport.offsetTop : 0;
  if (maxY <= 1) {
    // 画面に収まるのにずれている場合は先頭へ戻す
    if (y !== 0 || vvOffset !== 0) window.scrollTo(0, 0);
  } else if (y > maxY + 1 || y < 0) {
    window.scrollTo(0, Math.min(Math.max(y, 0), maxY));
  }
  updateScrollLock();
}
function scheduleRotateFix() {
  rotateFixTimers.forEach(clearTimeout);
  rotateFixTimers = [0, 60, 160, 320, 600].map((ms) =>
    setTimeout(() => requestAnimationFrame(clampScrollPosition), ms)
  );
}
function onViewportChange() {
  const now = window.innerWidth >= window.innerHeight ? "landscape" : "portrait";
  if (now !== lastOrientation) {
    lastOrientation = now;
    scheduleRotateFix();
  } else {
    // 向きが同じリサイズ（キーボード等）では位置を奪わず、範囲外のときだけ補正する
    requestAnimationFrame(clampScrollPosition);
  }
}
window.addEventListener("resize", onViewportChange);
window.addEventListener("orientationchange", scheduleRotateFix);
if (window.visualViewport) window.visualViewport.addEventListener("resize", onViewportChange);

function setCurrentSession(s) {
  currentSession = s;
  // 前の回の警告文（ハートビート不足など）が新しい回に残らないように消す
  $("timer-error").textContent = "";
  $("timer-idle").classList.toggle("hidden", !!s);
  $("timer-active").classList.toggle("hidden", !s);
  if (!s) $("reserve-late-note").classList.add("hidden");
  if (!s) updatePreview();
  updateWorkingMode();
  if (!s) { stopTimers(); return; }
  renderTimer();
  stopTimers();
  tickTimer = setInterval(renderTimer, 500);
  heartbeatTimer = setInterval(sendHeartbeat, 30000);
  if (s.status === "running") requestWakeLock();
}

function stopTimers() {
  if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
  if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
}

async function refetchSession() {
  if (!currentSession) return;
  const { data } = await sb.from("sessions").select("*").eq("id", currentSession.id).maybeSingle();
  if (data) { currentSession = data; renderTimer(); }
}

async function sendHeartbeat() {
  if (!currentSession || currentSession.status !== "running") return;
  const { error } = await sb.rpc("heartbeat", { p_session_id: currentSession.id });
  if (error) console.warn("heartbeat failed:", error.message);
}

function syncModeRows() {
  const cycle = $("task-mode").value === "cycle";
  $("cycle-settings").classList.toggle("hidden", !cycle);
  $("single-minutes-row").classList.toggle("hidden", cycle);
}
$("task-mode").addEventListener("change", () => { syncModeRows(); saveFormState(); updatePreview(); syncPresetChips(); });

/* プリセット: 進め方・時間・音を一括で入れる（タスク名・色はそのまま）。
   長押しで今の設定を上書き、設定タブでも編集できる。端末に保存。 */
const PRESET_DEFAULTS = [
  { name: "🍓プリセット", mode: "single", minutes: "15", sets: "4", focus: "25", breakMin: "5", longBreak: "15", sound: "chime", task: "🍓軽め" },
  { name: "🍅プリセット", mode: "cycle", minutes: "25", sets: "4", focus: "25", breakMin: "5", longBreak: "15", sound: "", task: "🍅タイマー" },
  { name: "🍎プリセット", mode: "cycle", minutes: "50", sets: "6", focus: "40", breakMin: "5", longBreak: "20", sound: "melody", task: "🍎ガッツリンゴ" },
];
function loadPresets() {
  try {
    const saved = JSON.parse(localStorage.getItem("mimamoru-presets") || "null");
    if (Array.isArray(saved) && saved.length === 3) {
      // サイクルは2セットから。旧保存の1セットは2に寄せる
      return saved.map((p, i) => {
        const merged = { ...PRESET_DEFAULTS[i], ...p };
        if (!(parseInt(merged.sets, 10) >= 2)) merged.sets = "2";
        return merged;
      });
    }
  } catch (e) { /* 壊れていたら初期値 */ }
  return PRESET_DEFAULTS.map((p) => ({ ...p }));
}
let presets = loadPresets();
function savePresets() {
  localStorage.setItem("mimamoru-presets", JSON.stringify(presets));
}
function presetMatches(p) {
  let on = $("task-mode").value === p.mode && $("task-longbreak").value === p.longBreak;
  if (on && p.sound) on = (localStorage.getItem("pomodoro-sound") || "chime") === p.sound;
  if (on && p.task) on = $("task-name").value.trim() === p.task;
  if (on && p.mode === "single") on = $("task-minutes").value === p.minutes;
  if (on && p.mode === "cycle") {
    on = $("task-sets").value === p.sets
      && $("task-focus-minutes").value === p.focus
      && $("task-break-minutes").value === p.breakMin;
  }
  return on;
}
function syncPresetChips() {
  document.querySelectorAll("[data-preset]").forEach((chip) => {
    chip.classList.toggle("on", presetMatches(presets[Number(chip.dataset.preset)]));
  });
}
function applyPreset(p) {
  if (p.task) { $("task-name").value = p.task; $("task-name").dispatchEvent(new Event("input")); }
  $("task-mode").value = p.mode;
  $("task-longbreak").value = p.longBreak;
  $("task-minutes").value = p.minutes;
  $("task-sets").value = p.sets;
  $("task-focus-minutes").value = p.focus;
  $("task-break-minutes").value = p.breakMin;
  if (p.sound) {
    localStorage.setItem("pomodoro-sound", p.sound);
    $("sound-select").value = p.sound;
    renderSoundChip();
  }
  syncModeRows();
  syncCustomInputs();
  saveFormState();
  updatePreview();
  syncPresetChips();
}
function currentSettingsAsPreset(name) {
  return {
    name,
    mode: $("task-mode").value,
    minutes: $("task-minutes").value,
    sets: $("task-sets").value,
    focus: $("task-focus-minutes").value,
    breakMin: $("task-break-minutes").value,
    longBreak: $("task-longbreak").value,
    sound: localStorage.getItem("pomodoro-sound") || "chime",
    task: $("task-name").value.trim(),
  };
}
function renderPresetChips() {
  const row = document.querySelector(".preset-row");
  row.innerHTML = "";
  presets.forEach((p, i) => {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "preset-chip";
    chip.dataset.preset = String(i);
    chip.textContent = p.name;
    let pressTimer = null;
    let longPressed = false;
    chip.addEventListener("pointerdown", () => {
      longPressed = false;
      pressTimer = setTimeout(async () => {
        longPressed = true;
        const name = await promptModal("プリセットの名前（今の設定で上書きします）", presets[i].name, 8);
        if (name === null) return;
        presets[i] = currentSettingsAsPreset(name.trim() || presets[i].name);
        savePresets();
        renderPresetChips();
        renderPresetEditor();
        syncPresetChips();
      }, 600);
    });
    const cancel = () => { if (pressTimer) clearTimeout(pressTimer); };
    chip.addEventListener("pointerup", cancel);
    chip.addEventListener("pointerleave", cancel);
    chip.addEventListener("pointercancel", cancel);
    chip.addEventListener("click", () => {
      if (longPressed) return;
      applyPreset(presets[i]);
    });
    row.appendChild(chip);
  });
  syncPresetChips();
}

/* 設定タブのプリセット編集 */
const PRESET_SELECTS = [
  ["mode", "タイプ", [["single", "1回"], ["cycle", "サイクル"]]],
  ["sets", "セット数", [["2", "2セット"], ["3", "3セット"], ["4", "4セット"], ["5", "5セット"], ["6", "6セット"]]],
  ["focus", "タスク時間", [["15", "15分"], ["20", "20分"], ["25", "25分"], ["30", "30分"], ["40", "40分"], ["50", "50分"]]],
  ["minutes", "タスク時間", [["15", "15分"], ["25", "25分"], ["50", "50分"]]],
  ["breakMin", "間休憩", [["3", "3分"], ["5", "5分"], ["10", "10分"], ["15", "15分"]]],
  ["longBreak", "長休憩", [["15", "15分"], ["20", "20分"], ["25", "25分"], ["30", "30分"]]],
  ["sound", "終了時の音", [["", "変えない"], ["off", "無音"], ["chime", "チャイム"], ["bell", "ベル"], ["alert", "アラート"], ["bird", "さえずり"], ["micro", "電子音"], ["melody", "メロディ"]]],
];
let presetDraft = null;
function renderPresetEditor() {
  const box = $("preset-editor");
  if (!box) return;
  if (!presetDraft) presetDraft = JSON.parse(JSON.stringify(presets));
  box.innerHTML = "";
  presetDraft.forEach((p, i) => {
    const wrap = document.createElement("div");
    wrap.className = "preset-edit";
    const nameLabel = document.createElement("label");
    nameLabel.textContent = `プリセット${i + 1}の名前`;
    const nameInput = document.createElement("input");
    nameInput.type = "text";
    nameInput.value = p.name;
    nameInput.addEventListener("change", () => {
      presetDraft[i].name = nameInput.value.trim();
    });
    wrap.appendChild(nameLabel);
    wrap.appendChild(nameInput);
    attachLimit(nameInput, 8);
    const taskLabel = document.createElement("label");
    taskLabel.textContent = "タスク名（空なら変えない）";
    const taskInput = document.createElement("input");
    taskInput.type = "text";
    taskInput.value = p.task || "";
    taskInput.placeholder = "例: 勉強";
    taskInput.addEventListener("change", () => {
      presetDraft[i].task = taskInput.value.trim();
    });
    wrap.appendChild(taskLabel);
    wrap.appendChild(taskInput);
    attachLimit(taskInput, 20);
    const grid = document.createElement("div");
    grid.className = "form-grid";
    for (const [key, label, options] of PRESET_SELECTS) {
      // 進め方に関係ない項目は出さない（単発=目標時間、サイクル=セット数・作業・休憩）
      if (p.mode === "single" && ["sets", "focus", "breakMin"].includes(key)) continue;
      if (p.mode === "cycle" && key === "minutes") continue;
      const cell = document.createElement("div");
      cell.className = "cell";
      const lab = document.createElement("label");
      lab.textContent = label;
      const sel = document.createElement("select");
      for (const [v, t] of options) {
        const opt = document.createElement("option");
        opt.value = v;
        opt.textContent = t;
        sel.appendChild(opt);
      }
      sel.value = p[key];
      if (sel.value !== p[key]) sel.value = options[0][0];
      sel.addEventListener("change", () => {
        presetDraft[i][key] = sel.value;
        if (key === "mode") renderPresetEditor();
      });
      cell.appendChild(lab);
      cell.appendChild(sel);
      grid.appendChild(cell);
    }
    wrap.appendChild(grid);
    box.appendChild(wrap);
  });
}
renderPresetChips();
renderPresetEditor();
$("btn-preset-edit").addEventListener("click", () => {
  presetDraft = JSON.parse(JSON.stringify(presets));
  renderPresetEditor();
  $("preset-edit-card").classList.remove("hidden");
  setSettingsListHidden(true);
  window.scrollTo({ top: 0 });
});
document.addEventListener("click", (e) => {
  const el = e.target.closest("[data-score]");
  if (el) showToast(`${el.dataset.score}点${el.dataset.breakdown || ""}`);
});
function showToast(msg) {
  let t = $("toast");
  if (!t) {
    t = document.createElement("div");
    t.id = "toast";
    t.className = "toast";
    document.body.appendChild(t);
  }
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => t.classList.remove("show"), 1800);
}
$("btn-preset-save").addEventListener("click", () => {
  if (presetDraft && presetDraft.some((p) => !p.name.trim())) {
    alert("プリセットの名前が空のものがあります。名前を入れてください。");
    return;
  }
  if (presetDraft && presetDraft.some((p) => charLen(p.name.trim()) > 8)) {
    alert("プリセットの名前は8文字までです。");
    return;
  }
  if (presetDraft && presetDraft.some((p) => charLen((p.task || "").trim()) > 20)) {
    alert("プリセットのタスク名は20文字までです。");
    return;
  }
  if (presetDraft) {
    const names = presetDraft.map((p) => p.name.trim());
    if (new Set(names).size !== names.length) {
      alert("プリセットの名前が重複しています。違う名前にしてください。");
      return;
    }
  }
  if (presetDraft) {
    presets = presetDraft;
    presetDraft = null;
    savePresets();
    renderPresetChips();
  }
  showToast("保存しました");
  $("preset-edit-card").classList.add("hidden");
  setSettingsListHidden(false);
  window.scrollTo({ top: 0 });
});
$("btn-preset-back").addEventListener("click", () => {
  if (presetDraft && JSON.stringify(presetDraft) !== JSON.stringify(presets)) {
    if (!window.confirm("保存されていません。変更を破棄して戻りますか？")) return;
  }
  presetDraft = null;
  $("preset-edit-card").classList.add("hidden");
  setSettingsListHidden(false);
  window.scrollTo({ top: 0 });
});
function attachLongPressMain(box) {
  for (const el of box.querySelectorAll("[data-main-pair]")) {
    if (el.dataset.isMain === "1") continue;
    let timer = null;
    let sx = 0, sy = 0;
    const cancel = () => { if (timer) { clearTimeout(timer); timer = null; } };
    el.addEventListener("pointerdown", (e) => {
      if (e.target.closest("button")) return;
      sx = e.clientX; sy = e.clientY;
      cancel();
      timer = setTimeout(async () => {
        timer = null;
        if (!window.confirm(`${el.dataset.name}さんをメインのみまもりにしますか？\n評価設定と記録の削除はメインのみまもりが担当します。`)) return;
        const { error } = await sb.rpc("set_main_supervisor", { p_pair_id: el.dataset.mainPair });
        if (error) { alert(`変更できませんでした: ${error.message}`); return; }
        await refresh();
      }, 600);
    });
    el.addEventListener("pointerup", cancel);
    el.addEventListener("pointerleave", cancel);
    el.addEventListener("pointercancel", cancel);
    el.addEventListener("pointermove", (e) => {
      if (Math.abs(e.clientX - sx) > 10 || Math.abs(e.clientY - sy) > 10) cancel();
    });
    el.addEventListener("contextmenu", (e) => e.preventDefault());
  }
}

const EVAL_FIELDS = [
  ["hidden", "離脱の減点（1回）"],
  ["gap", "サボりの減点（1回）"],
  ["pause", "停止の減点（1回）"],
  ["longPause", "長い停止の減点（3分超・1回）"],
  ["rankS", "Sランク（点以上）"],
  ["rankA", "Aランク（点以上）"],
  ["rankB", "Bランク（点以上）"],
  ["rankC", "Cランク（点以上）"],
];
let evalDraft = null;
function renderEvalEditor() {
  if (!evalDraft) evalDraft = { ...evalSettings };
  const box = $("eval-editor");
  box.innerHTML = "";
  const wrap = document.createElement("div");
  wrap.className = "preset-edit";
  const modeLabel = document.createElement("label");
  modeLabel.textContent = "評価";
  wrap.appendChild(modeLabel);
  const seg = document.createElement("div");
  seg.className = "eval-mode-seg";
  for (const [mode, label] of [["rank", "ランク"], ["hanamaru", "💮"], ["none", "なし"]]) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    b.classList.toggle("on", evalDraft.mode === mode);
    b.addEventListener("click", () => {
      evalDraft = { ...evalDraft, mode };
      renderEvalEditor();
    });
    seg.appendChild(b);
  }
  wrap.appendChild(seg);
  const fields = evalDraft.mode === "hanamaru"
    ? [["hanamaru", "💮がつく点数（点以上）"], ...EVAL_FIELDS.slice(0, 4)]
    : evalDraft.mode === "rank" ? EVAL_FIELDS : [];
  for (const [key, label] of fields) {
    const lab = document.createElement("label");
    lab.textContent = label;
    const input = document.createElement("input");
    input.type = "number";
    input.min = "0";
    input.max = "100";
    input.inputMode = "numeric";
    input.value = evalDraft[key];
    input.addEventListener("change", () => {
      evalDraft = normalizeEval({ ...evalDraft, [key]: input.value });
      input.value = evalDraft[key];
    });
    wrap.appendChild(lab);
    wrap.appendChild(input);
  }
  box.appendChild(wrap);
}
$("btn-eval-edit").addEventListener("click", () => {
  evalDraft = { ...evalSettings };
  renderEvalEditor();
  $("eval-edit-card").classList.remove("hidden");
  setSettingsListHidden(true);
  window.scrollTo({ top: 0 });
});
$("btn-eval-save").addEventListener("click", async () => {
  const d = normalizeEval(evalDraft || evalSettings);
  if (d.mode === "rank" && !(d.rankS > d.rankA && d.rankA > d.rankB && d.rankB > d.rankC)) {
    alert("ランクの境目は S > A > B > C の順にしてください。");
    return;
  }
  const { error } = await sb.from("profiles")
    .update({ eval_settings: d }).eq("id", currentUser.id);
  if (error) { alert(`保存できませんでした: ${error.message}`); return; }
  evalSettings = d;
  evalDraft = null;
  showToast("保存しました");
  $("eval-edit-card").classList.add("hidden");
  setSettingsListHidden(false);
  window.scrollTo({ top: 0 });
  if (myProfile && myProfile.role === "supervisor") await loadSupervisor();
});
$("btn-eval-back").addEventListener("click", async () => {
  if (evalDraft && JSON.stringify(normalizeEval(evalDraft)) !== JSON.stringify(normalizeEval(evalSettings))) {
    if (!window.confirm("保存されていません。変更を破棄して戻りますか？")) return;
  }
  evalDraft = null;
  $("eval-edit-card").classList.add("hidden");
  setSettingsListHidden(false);
  window.scrollTo({ top: 0 });
  if (myProfile && myProfile.role === "supervisor") await loadSupervisor();
});
$("btn-eval-reset").addEventListener("click", () => {
  if (!window.confirm("評価設定を初期値に戻しますか？（保存するで確定）")) return;
  evalDraft = { ...EVAL_DEFAULT };
  renderEvalEditor();
});

$("btn-preset-reset").addEventListener("click", () => {
  if (!window.confirm("プリセットを初期値に戻しますか？（保存するで確定）")) return;
  presetDraft = PRESET_DEFAULTS.map((p) => ({ ...p }));
  renderPresetEditor();
});

/* 待機画面のプレビュー: 設定した作業時間を円の中に表示する */
function updatePreview() {
  const cycle = $("task-mode").value === "cycle";
  const mins = cycle
    ? readMinutes("task-focus-minutes", "task-focus-custom")
    : readMinutes("task-minutes", "task-minutes-custom");
  $("preview-text").textContent = validMinutes(mins) ? fmtClock(mins * 60) : "--:--";
  $("timer-task-plus").disabled = validMinutes(mins) && mins >= 180;
  $("timer-task-minus").disabled = validMinutes(mins) && mins <= 1;
}
/* 円の外側 左＋・右−: タスク時間を5分キリ番で増減する（1〜180分、予約と同じ）。
   セレクトにある分数はそのまま選び、無い分数はカスタムに入れる。
   ボタンは待機画面（#timer-idle）の中だけにあるので作業中・休憩中・カウントダウン中は出ない。 */
function stepTaskMinutes(dir) {
  const cycle = $("task-mode").value === "cycle";
  const selId = cycle ? "task-focus-minutes" : "task-minutes";
  const customId = cycle ? "task-focus-custom" : "task-minutes-custom";
  const cur = readMinutes(selId, customId);
  const base = validMinutes(cur) ? cur : 25;
  let next = dir > 0 ? (Math.floor(base / 5) + 1) * 5 : (Math.ceil(base / 5) - 1) * 5;
  next = Math.min(180, Math.max(1, next));
  const sel = $(selId);
  if ([...sel.options].some((o) => o.value === String(next))) {
    sel.value = String(next);
  } else {
    sel.value = "custom";
    $(customId).value = String(next);
  }
  syncCustomInputs();
  saveFormState();
  updatePreview();
  syncPresetChips();
}
$("timer-task-plus").addEventListener("click", () => stepTaskMinutes(1));
$("timer-task-minus").addEventListener("click", () => stepTaskMinutes(-1));

/* 時間の読み取り: 選択式 or カスタム入力（1〜600分） */
const CUSTOM_PAIRS = [
  ["task-focus-minutes", "task-focus-custom"],
  ["task-break-minutes", "task-break-custom"],
  ["task-longbreak", "task-longbreak-custom"],
  ["task-minutes", "task-minutes-custom"],
];
function syncCustomInputs() {
  for (const [s, c] of CUSTOM_PAIRS) $(c).classList.toggle("hidden", $(s).value !== "custom");
}
function readMinutes(selectId, customId) {
  if ($(selectId).value === "custom") return parseInt($(customId).value, 10);
  return parseInt($(selectId).value, 10);
}
function validMinutes(v) { return Number.isFinite(v) && v >= 1 && v <= 180; }
for (const [s, c] of CUSTOM_PAIRS) {
  $(s).addEventListener("change", () => { syncCustomInputs(); saveFormState(); updatePreview(); syncPresetChips(); });
  $(c).addEventListener("input", () => { saveFormState(); updatePreview(); });
}

/* フォームの前回入力を端末に記憶する（タスク名・進め方・セット数・各時間） */
function saveFormState() {
  const data = {
    task: $("task-name").value,
    mode: $("task-mode").value,
    sets: $("task-sets").value,
    minutes: $("task-minutes").value, minutesCustom: $("task-minutes-custom").value,
    focus: $("task-focus-minutes").value, focusCustom: $("task-focus-custom").value,
    brk: $("task-break-minutes").value, brkCustom: $("task-break-custom").value,
    longbrk: $("task-longbreak").value, longbrkCustom: $("task-longbreak-custom").value,
  };
  try { localStorage.setItem("pomodoro-form", JSON.stringify(data)); } catch (e) { /* 保存できなくても続行 */ }
}
function restoreFormState() {
  let d = null;
  try { d = JSON.parse(localStorage.getItem("pomodoro-form") || "null"); } catch (e) { /* 壊れていたら初期値のまま */ }
  if (!d) return;
  const set = (id, v) => { if (v != null && v !== "") $(id).value = v; };
  set("task-name", d.task); set("task-mode", d.mode);
  // サイクルは2セットから。旧保存の1セットは2に寄せる（選択肢が無く空欄になるのを防ぐ）
  set("task-sets", parseInt(d.sets, 10) >= 2 ? d.sets : "2");
  set("task-minutes", d.minutes); set("task-minutes-custom", d.minutesCustom);
  set("task-focus-minutes", d.focus); set("task-focus-custom", d.focusCustom);
  set("task-break-minutes", d.brk); set("task-break-custom", d.brkCustom);
  set("task-longbreak", d.longbrk); set("task-longbreak-custom", d.longbrkCustom);
  syncModeRows();
  syncCustomInputs();
}
$("task-name").addEventListener("input", () => {
  saveFormState(); syncPresetChips();
  if (charLen($("task-name").value.trim()) <= 20) $("start-error").textContent = "";
});
$("task-sets").addEventListener("change", () => { saveFormState(); syncPresetChips(); });
restoreFormState();
updatePreview();
syncPresetChips();

async function startFocusSession(task, minutes) {
  const cyc = loadCycle();
  const baseArgs = {
    p_task_name: task, p_target_minutes: minutes,
    p_mode: cyc && !cyc.single ? "cycle" : "single",
    p_set_index: cyc && !cyc.single ? cyc.setIndex : null,
    p_total_sets: cyc && !cyc.single ? (cyc.totalSets || 4) : null,
  };
  let { data, error } = await sb.rpc("start_session", {
    ...baseArgs,
    p_accent_color: localStorage.getItem("pomodoro-accent") || "#16a34a",
  });
  if (error) {
    // サーバー側の拡張（色の記録）が未適用の間は、色なしで再試行する
    const retry = await sb.rpc("start_session", baseArgs);
    if (!retry.error) { data = retry.data; error = null; }
  }
  if (error) {
    // サーバー側の拡張（サイクル記録）が未適用の間は、従来の引数で再試行する
    const retry = await sb.rpc("start_session", {
      p_task_name: task, p_target_minutes: minutes,
    });
    if (!retry.error) { data = retry.data; error = null; }
  }
  if (error) return { error };
  const { data: row } = await sb.from("sessions").select("*").eq("id", data).maybeSingle();
  if (row) {
    setCurrentSession(row);
    sendHeartbeat();
    recordCycleState(); // サイクル全体の終了予定をサーバーへ
  }
  return { row };
}

function autoAdvanceOn() { return localStorage.getItem("mimamoru-auto-advance") === "1"; }
function renderAutoAdvance() { document.querySelectorAll(".btn-auto-advance").forEach((b) => b.classList.toggle("on", autoAdvanceOn())); }
document.querySelectorAll(".btn-auto-advance").forEach((b) => b.addEventListener("click", () => {
  localStorage.setItem("mimamoru-auto-advance", autoAdvanceOn() ? "0" : "1");
  if (!autoAdvanceOn() && autoAdvanceTimer) { clearTimeout(autoAdvanceTimer); autoAdvanceTimer = null; }
  if (autoAdvanceOn()) autoAdvanceSuppressed = false; // 明示的にONにしたら自動進行を再開する
  renderAutoAdvance();
}));
renderAutoAdvance();
let autoAdvanceTimer = null;
let manualStartCheckPending = false; // 手動開始の予約重なりチェック中（取得・警告表示中）
let autoAdvanceSuppressed = false; // 長休憩終了後に手動で「もう一度」を押したら自動進行を止める
function scheduleAutoAdvance(btnId) {
  if (!autoAdvanceOn() || autoAdvanceTimer || manualStartCheckPending || autoAdvanceSuppressed) return;
  autoAdvanceTimer = setTimeout(() => { autoAdvanceTimer = null; $(btnId).click(); }, 5000);
}
/* 手動開始が次の予約と重ならないか確認する。
   終了予定 = 今 + 5秒カウントダウン + 合計時間（長休憩まで含む）。
   終了予定が予約開始を過ぎる場合は開始不可、終了予定+10分の余裕が
   予約開始1分前（準備画面）にかかる場合は確認を出す。
   durationMin が null（入力不正）のときはチェックせず従来のエラー表示に任せる。 */
function manualStartDurationMin(cycle, sets, focusMin, breakMin, longBreakMin) {
  if (!validMinutes(focusMin) || !validMinutes(longBreakMin) || (cycle && !validMinutes(breakMin))) return null;
  if (!cycle) return focusMin + longBreakMin;
  const n = Number.isFinite(sets) && sets >= 1 ? sets : 2;
  return n * focusMin + (n - 1) * breakMin + longBreakMin;
}
function manualStartDurationMinFromForm() {
  const task = $("task-name").value.trim() || "勉強";
  if (charLen(task) > 20) return null;
  const cycle = $("task-mode").value === "cycle";
  const minutes = cycle
    ? readMinutes("task-focus-minutes", "task-focus-custom")
    : readMinutes("task-minutes", "task-minutes-custom");
  const sets = Math.min(6, Math.max(2, parseInt($("task-sets").value, 10) || 2));
  return manualStartDurationMin(cycle, sets, minutes,
    readMinutes("task-break-minutes", "task-break-custom"),
    readMinutes("task-longbreak", "task-longbreak-custom"));
}
function manualStartDurationMinFromCycle(cyc) {
  if (!cyc) return null;
  if (cyc.single) {
    return manualStartDurationMin(false, 1, cyc.focusMin || 25, cyc.breakMin || 5, cyc.longBreak || 15);
  }
  return manualStartDurationMin(true, cyc.totalSets || 4, cyc.focusMin || 25,
    cyc.breakMin || 5, cyc.longBreak || 15);
}
function fmtManualCheckTime(ms) {
  const d = new Date(ms);
  const now = new Date();
  const sameDay = d.getFullYear() === now.getFullYear()
    && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  return sameDay ? fmtReserveTime(ms) : fmtReserveAt(ms);
}
async function checkManualStartAgainstReservation(durationMin) {
  if (durationMin == null) return true;
  if (!currentUser || !myProfile || myProfile.role !== "performer") return true;
  if (manualStartCheckPending) return false;
  manualStartCheckPending = true;
  try {
    try { await fetchServerReservations(); } catch (e) { /* 失敗時は手元のリストで判定 */ }
    // 取得中に予約の準備・発火が始まっていたら、手動開始はしない
    if (firingReserveId || prepReserveId || window.__reservePrep || currentSession) return false;
    const now = Date.now();
    const next = allReservations().find((r) => new Date(r.at).getTime() > now);
    if (!next) return true;
    const reserveAt = new Date(next.at).getTime();
    const endAt = now + 5000 + durationMin * 60000;
    if (endAt > reserveAt) {
      alert(`${fmtManualCheckTime(reserveAt)}に予約があるため開始できません（終了予定 ${fmtManualCheckTime(endAt)}）`);
      return false;
    }
    if (endAt > reserveAt - 11 * 60000) {
      const ok = window.confirm(
        `${fmtManualCheckTime(reserveAt)}に予約があります（終了予定 ${fmtManualCheckTime(endAt)}）。このまま開始しますか？`);
      if (!ok) return false;
      // 確認中に予約時刻を過ぎていたら、手動開始せず予約側の発火に任せる
      if (Date.now() >= reserveAt || firingReserveId || prepReserveId || currentSession) return false;
    }
    return true;
  } finally {
    manualStartCheckPending = false;
  }
}
async function startSession() {
  autoAdvanceSuppressed = false;
  primeAudio();
  $("start-error").textContent = "";
  const task = $("task-name").value.trim() || "勉強";
  if (charLen(task) > 20) { $("start-error").textContent = "タスク名は20文字までです。"; return; }
  const cycle = $("task-mode").value === "cycle";
  const minutes = cycle
    ? readMinutes("task-focus-minutes", "task-focus-custom")
    : readMinutes("task-minutes", "task-minutes-custom");
  const breakMin = readMinutes("task-break-minutes", "task-break-custom");
  const longBreakMin = readMinutes("task-longbreak", "task-longbreak-custom");
  if (!validMinutes(minutes) || !validMinutes(longBreakMin) || (cycle && !validMinutes(breakMin))) {
    $("start-error").textContent = "時間は1〜180分の数字で入力してください。";
    return;
  }
  saveFormState();
  if (cycle) {
    saveCycle({
      task,
      setIndex: 1,
      totalSets: Math.max(2, parseInt($("task-sets").value, 10) || 2),
      focusMin: minutes,
      breakMin,
      longBreak: longBreakMin,
      phase: "focus",
    });
  } else {
    // 単発も終わったら長休憩に入る（1セットのサイクルとして扱う）
    saveCycle({
      task,
      setIndex: 1,
      totalSets: 1,
      focusMin: minutes,
      breakMin,
      longBreak: longBreakMin,
      phase: "focus",
      single: true,
    });
  }
  const { error } = await startFocusSession(task, minutes);
  if (error) { $("start-error").textContent = error.message; saveCycle(null); clearCycleState(); return; }
  window.scrollTo({ top: 0, behavior: "smooth" });
}
let countdownTimer = null;
function endCountdownUI() {
  window.__countingDown = false;
  updateWorkingMode();
  $("btn-pause").disabled = false;
  $("ring-prog").style.transition = "";
}
$("btn-start").addEventListener("click", async () => {
  if (manualStartCheckPending || window.__countingDown) return;
  primeAudio();
  $("btn-start").disabled = true;
  let canStart;
  try {
    canStart = await checkManualStartAgainstReservation(manualStartDurationMinFromForm());
  } finally {
    // 予約の準備・発火が始まっていたら、そちらの無効化を上書きしない
    if (!prepReserveId && !firingReserveId) $("btn-start").disabled = false;
  }
  if (!canStart) return;
  window.__countingDown = true;
  updateWorkingMode();
  const task = $("task-name").value.trim() || "勉強";
  const cycle = $("task-mode").value === "cycle";
  const minutes = cycle ? readMinutes("task-focus-minutes", "task-focus-custom") : readMinutes("task-minutes", "task-minutes-custom");
  $("timer-idle").classList.add("hidden");
  $("timer-active").classList.remove("hidden");
  $("timer-end").textContent = "";
  $("timer-task").textContent = `${task} / 目標 ${minutes}分`;
  $("cycle-info").textContent = "";
  $("timer-status").textContent = "スマホを置いてね";
  $("btn-pause").classList.remove("hidden");
  $("btn-pause").disabled = true;
  $("btn-resume").classList.add("hidden");
  $("btn-finish").classList.remove("hidden");
  $("btn-finish").disabled = true;
  $("btn-abandon").classList.remove("hidden");
  $("btn-abandon").disabled = false;
  const ring = $("ring-prog");
  ring.style.transition = "none";
  ring.style.strokeDashoffset = "0";
  void ring.getBoundingClientRect();
  ring.style.transition = "stroke-dashoffset 5s linear";
  ring.style.strokeDashoffset = String(CIRCUMFERENCE);
  let n = 5;
  $("timer-text").textContent = n;
  countdownTimer = setInterval(() => {
    n--;
    if (n <= 0) {
      clearInterval(countdownTimer); countdownTimer = null;
      endCountdownUI();
      startSession();
    } else {
      $("timer-text").textContent = n;
    }
  }, 1000);
});

$("btn-pause").addEventListener("click", async () => {
  if (!currentSession) return; // カウントダウン中・予約準備中は押せない（念のため）
  const reason = await promptModal("一時停止の理由を入力してください", "電話", 20);
  if (!reason) return;
  const { error } = await sb.rpc("pause_session", {
    p_session_id: currentSession.id, p_reason: reason,
  });
  if (error) { $("timer-error").textContent = error.message; return; }
  await releaseWakeLock();
  await refetchSession();
});

$("btn-resume").addEventListener("click", async () => {
  if (!currentSession) return;
  const { error } = await sb.rpc("resume_session", { p_session_id: currentSession.id });
  if (error) { $("timer-error").textContent = error.message; return; }
  await refetchSession();
  await requestWakeLock();
  sendHeartbeat();
});

/* タイマー終了から1分超過したら、自動で終了して休憩へ進む。
   終了音をタップで止めたら、止めた時点から15秒で進む（overdueDeadlineMs）。
   renderTimer（500ms間隔）と画面復帰時に判定するので、裏・スリープで
   タイマーが止まっていても、戻ってきた時点で超過していればその場で進む。
   「自動で進む」ONのときは従来どおり5秒で進むので、こちらは発火しない。
   終了処理が失敗した場合は30秒あけて再試行する（連打防止）。 */
const TIMER_OVERDUE_AUTO_SEC = 60;
let timerOverdueFiredFor = null; // 自動終了を試みたセッションID（二重発火防止）
let timerOverdueLastTryAt = 0;
let timerOverdueAutoPending = false; // 自動終了で進んだら、休憩入り後にトーストを出す
function maybeAutoFinishOverdueTimer(s, remaining) {
  if (!s || s.status !== "running") return; // 一時停止中は対象外
  const endMs = Date.now() + remaining * 1000;
  if (Date.now() < overdueDeadlineMs(endMs, TIMER_OVERDUE_AUTO_SEC * 1000)) return;
  if (timerOverdueFiredFor === s.id && Date.now() - timerOverdueLastTryAt < 30000) return;
  if ((autoAdvanceOn() && !autoAdvanceSuppressed) || autoAdvanceTimer) return; // 5秒の自動進行に任せる
  if (manualStartCheckPending) return;
  if (prepReserveId || firingReserveId || window.__reservePrep) return; // 予約の準備・発火と競合させない
  timerOverdueFiredFor = s.id;
  timerOverdueLastTryAt = Date.now();
  timerOverdueAutoPending = true;
  $("btn-finish").click();
}
/* 裏・スリープから戻ってきたら、タイマー画面を描き直して1分超過を判定する */
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && currentSession) renderTimer();
});

$("btn-finish").addEventListener("click", async () => {
  if (autoAdvanceTimer) { clearTimeout(autoAdvanceTimer); autoAdvanceTimer = null; }
  const overdueAuto = timerOverdueAutoPending;
  timerOverdueAutoPending = false;
  if (!currentSession) return;
  $("timer-error").textContent = "";
  const finishedSessionId = currentSession.id;
  const { error } = await sb.rpc("finish_session", { p_session_id: currentSession.id });
  if (error) { $("timer-error").textContent = error.message; return; }
  await releaseWakeLock();
  stopFlash();
  setCurrentSession(null);
  const cyc = loadCycle();
  if (cyc) {
    // サイクル: 最終セットの後は長休憩、それ以外は通常休憩へ
    const isLong = cyc.setIndex >= (cyc.totalSets || 4);
    startBreak(isLong ? cyc.longBreak : (cyc.breakMin || 5), isLong, cyc, finishedSessionId);
    if (overdueAuto) showToast("自動で休憩に入りました");
    await loadPerformer();
    return;
  }
  $("timer-idle").classList.remove("hidden");
  $("timer-active").classList.add("hidden");
  if (overdueAuto) showToast("自動で終了しました");
  await loadPerformer();
});

$("btn-abandon").addEventListener("click", async () => {
  if (prepReserveId) {
    // 予約準備中の中断 = 予約キャンセル（キャンセル不可の予約ではボタン自体を出さない）
    cancelReservation(prepReserveId);
    return;
  }
  if (countdownTimer) {
    clearInterval(countdownTimer); countdownTimer = null;
    endCountdownUI();
    $("timer-active").classList.add("hidden");
    $("timer-idle").classList.remove("hidden");
    return;
  }
  if (!currentSession) return;
  if (!window.confirm("この回を中断しますか？記録は残りますが実績にはなりません。")) return;
  const { error } = await sb.rpc("abandon_session", { p_session_id: currentSession.id });
  if (error) { $("timer-error").textContent = error.message; return; }
  await releaseWakeLock();
  stopFlash();
  saveCycle(null);
  clearCycleState();
  setCurrentSession(null);
  $("timer-idle").classList.remove("hidden");
  $("timer-active").classList.add("hidden");
  await loadPerformer();
});

/* ---------- サボらん人: 休憩（サイクル用、端末側タイマー） ---------- */

let breakTimer = null;
/* 間休憩が終わって1分超過したら、次のセットを自動で開始する（長休憩は対象外）。
   終了音をタップで止めたら、止めた時点から15秒で開始する（overdueDeadlineMs）。 */
const BREAK_OVERDUE_AUTO_MS = 60000;
let breakOverdueFiredFor = null; // 自動開始済みの休憩終了時刻（二重発火防止）
let breakOverdueAutoPending = false; // 自動開始で次へ進んだら、開始後にトーストを出す

function startBreak(minutes, isLong, cyc, sessionId) {
  breakOverdueFiredFor = null;
  breakOverdueAutoPending = false;
  autoAdvanceSuppressed = false;
  cyc.phase = "break";
  cyc.breakEndsAt = Date.now() + minutes * 60000;
  cyc.breakTotal = minutes * 60;
  cyc.breakIsLong = isLong;
  cyc.lastSessionId = sessionId || null;
  cyc.breakEndLogged = false;
  saveCycle(cyc);
  // みまもり画面の「休憩中」表示用に、休憩の開始をサーバーへ知らせる
  // detail は "分数"（間休憩）/ "分数:long"（長休憩）。従来形式も読める
  if (sessionId) logBreakEvent(sessionId, "break_started", `${minutes}${isLong ? ":long" : ""}`);
  recordCycleState(); // 休憩＋残りセット分の終了予定をサーバーへ
  showBreak();
}

/* 休憩イベントをサーバーへ送る。失敗（error・通信例外とも）は間隔をあけて再送する。
   重複しても同じ内容のイベントが増えるだけで表示判定には影響しない */
function logBreakEvent(sessionId, type, detail) {
  const delays = [300, 1000, 3000];
  const send = (attempt) => {
    let result;
    try {
      result = sb.rpc("log_event", { p_session_id: sessionId, p_type: type, p_detail: detail });
    } catch (e) {
      result = Promise.reject(e);
    }
    Promise.resolve(result).then(({ error }) => {
      if (error && attempt < delays.length) setTimeout(() => send(attempt + 1), delays[attempt]);
    }).catch(() => {
      if (attempt < delays.length) setTimeout(() => send(attempt + 1), delays[attempt]);
    });
  };
  send(0);
}

/* 休憩の終了をサーバーへ知らせる（1回だけ） */
function markBreakEnded() {
  const cyc = loadCycle();
  if (!cyc || cyc.phase !== "break" || !cyc.lastSessionId || cyc.breakEndLogged) return;
  cyc.breakEndLogged = true;
  saveCycle(cyc);
  logBreakEvent(cyc.lastSessionId, "break_ended", "");
}

function showBreak() {
  const cyc = loadCycle();
  if (!cyc || cyc.phase !== "break") return;
  $("timer-idle").classList.add("hidden");
  $("timer-active").classList.add("hidden");
  $("timer-break").classList.remove("hidden");
  $("break-label").textContent = cyc.breakIsLong ? "長休憩中" : "休憩中";
  $("btn-break-next").textContent = cyc.breakIsLong
    ? (cyc.single ? "終了" : "サイクル終了")
    : `${cyc.setIndex + 1}セット目を開始する`;
  // 長休憩のときだけ「もう一度同じ内容ではじめる」を出す
  $("btn-break-repeat").classList.toggle("hidden", !cyc.breakIsLong);
  // 長休憩（最終）では「サイクルをやめる」は「サイクル完了（最初に戻る）」と同じ役割なので出さない
  $("btn-break-end").classList.toggle("hidden", !!cyc.breakIsLong);
  updateWorkingMode();
  requestWakeLock();
  if (breakTimer) clearInterval(breakTimer);
  renderBreak();
  breakTimer = setInterval(renderBreak, 500);
}

function renderBreak() {
  const cyc = loadCycle();
  if (!cyc || cyc.phase !== "break") return;
  if (!wakeLock || wakeLock.released) requestWakeLock();
  const remaining = Math.max(0, Math.round((cyc.breakEndsAt - Date.now()) / 1000));
  $("break-text").textContent = fmtClock(remaining);
  $("break-end").textContent = remaining > 0
    ? `${fmtEndTime(cyc.breakEndsAt)} 終了予定` : "";
  const progress = cyc.breakTotal > 0 ? Math.min(1, 1 - remaining / cyc.breakTotal) : 1;
  $("ring-prog-break").style.strokeDashoffset = String(CIRCUMFERENCE * (1 - progress));
  if (remaining <= 0) {
    $("break-status").textContent = cyc.breakIsLong
      ? "休憩が終わりました。ボタンを押して次へ進んでください。"
      : "休憩が終わりました。1分超過で自動で開始します。";
    markBreakEnded();
    startFlash();
    scheduleAutoAdvance("btn-break-next");
    maybeAutoStartOverdueBreak(cyc);
  } else {
    flashDismissed = false;
    flashDismissedAt = null;
    $("break-status").textContent = "";
  }
}

/* 間休憩の終了から1分超過していたら、次のセットを自動で開始する。
   終了音を止めた場合は止めた時点から15秒で開始する。
   renderBreak（500ms間隔）と画面復帰時に判定するので、裏・スリープで
   タイマーが止まっていても、戻ってきた時点で超過していればその場で始まる。
   「自動で進む」ONのときは従来どおり5秒で進むので、こちらは発火しない。 */
function maybeAutoStartOverdueBreak(cyc) {
  if (!cyc || cyc.phase !== "break" || cyc.breakIsLong) return;
  if (!Number.isFinite(cyc.breakEndsAt)) return;
  if (Date.now() < overdueDeadlineMs(cyc.breakEndsAt, BREAK_OVERDUE_AUTO_MS)) return;
  if (breakOverdueFiredFor === cyc.breakEndsAt) return;
  if (autoAdvanceOn() || autoAdvanceTimer) return; // 5秒の自動進行に任せる
  if (manualStartCheckPending || currentSession) return;
  if (prepReserveId || firingReserveId || window.__reservePrep) return; // 予約の準備・発火と競合させない
  breakOverdueFiredFor = cyc.breakEndsAt;
  breakOverdueAutoPending = true;
  $("btn-break-next").click();
}
/* 裏・スリープから戻ってきたら、休憩画面を描き直して1分超過を判定する */
document.addEventListener("visibilitychange", () => {
  if (document.hidden) return;
  const cyc = loadCycle();
  if (cyc && cyc.phase === "break" && !$("timer-break").classList.contains("hidden")) renderBreak();
});

function endBreakView() {
  breakOverdueFiredFor = null;
  breakOverdueAutoPending = false;
  if (breakTimer) { clearInterval(breakTimer); breakTimer = null; }
  stopFlash();
  $("timer-break").classList.add("hidden");
}

$("btn-break-next").addEventListener("click", async () => {
  if (manualStartCheckPending) return;
  const overdueAuto = breakOverdueAutoPending;
  breakOverdueAutoPending = false;
  if (autoAdvanceTimer) { clearTimeout(autoAdvanceTimer); autoAdvanceTimer = null; }
  primeAudio();
  markBreakEnded();
  const cyc = loadCycle();
  endBreakView();
  if (!cyc) { $("timer-idle").classList.remove("hidden"); return; }
  if (cyc.breakIsLong) {
    saveCycle(null);
    clearCycleState();
    $("timer-idle").classList.remove("hidden");
    $("done-modal").classList.remove("hidden");
    await loadPerformer();
    return;
  }
  cyc.setIndex += 1;
  cyc.phase = "focus";
  delete cyc.breakEndsAt;
  saveCycle(cyc);
  const { error } = await startFocusSession(cyc.task, cyc.focusMin || 25);
  if (error) {
    alert(`次の集中を開始できませんでした: ${error.message}`);
    saveCycle(null);
    clearCycleState();
    $("timer-idle").classList.remove("hidden");
    return;
  }
  if (overdueAuto) showToast("自動で開始しました");
});

$("btn-break-repeat").addEventListener("click", async () => {
  if (manualStartCheckPending) return;
  if (autoAdvanceTimer) { clearTimeout(autoAdvanceTimer); autoAdvanceTimer = null; }
  primeAudio();
  const cycBefore = loadCycle();
  // 長休憩が終わった後の手動操作なので、警告でやめた場合も自動で進ませない
  if (cycBefore && cycBefore.phase === "break" && cycBefore.breakEndsAt
      && cycBefore.breakEndsAt <= Date.now()) {
    autoAdvanceSuppressed = true;
  }
  $("btn-break-repeat").disabled = true;
  let canStart;
  try {
    canStart = await checkManualStartAgainstReservation(manualStartDurationMinFromCycle(cycBefore));
  } finally {
    $("btn-break-repeat").disabled = false;
  }
  if (!canStart) return; // 休憩画面のまま（終了ボタン等で予約側へ進める）
  autoAdvanceSuppressed = false;
  markBreakEnded();
  const cyc = loadCycle();
  endBreakView();
  if (!cyc) { $("timer-idle").classList.remove("hidden"); return; }
  // 同じタスク・同じ設定のまま、1セット目からもう一周する
  const again = {
    task: cyc.task,
    setIndex: 1,
    totalSets: cyc.totalSets || 4,
    focusMin: cyc.focusMin || 25,
    breakMin: cyc.breakMin || 5,
    longBreak: cyc.longBreak || 15,
    phase: "focus",
    single: !!cyc.single,
  };
  saveCycle(again);
  const { error } = await startFocusSession(again.task, again.focusMin);
  if (error) {
    alert(`開始できませんでした: ${error.message}`);
    saveCycle(null);
    clearCycleState();
    $("timer-idle").classList.remove("hidden");
    return;
  }
  window.scrollTo({ top: 0, behavior: "smooth" });
});

$("btn-break-end").addEventListener("click", async () => {
  if (manualStartCheckPending) return;
  if (autoAdvanceTimer) { clearTimeout(autoAdvanceTimer); autoAdvanceTimer = null; }
  if (!window.confirm("サイクルをやめますか？（完了したセットの実績はそのまま残ります）")) return;
  markBreakEnded();
  endBreakView();
  await releaseWakeLock();
  saveCycle(null);
  clearCycleState();
  $("timer-idle").classList.remove("hidden");
  await loadPerformer();
});

/* ---------- Wake Lock / 画面離脱の記録 ---------- */

function wakeLockNeeded() {
  return wakeLockWanted || supWakeLockWanted;
}

async function acquireWakeLock() {
  if (!("wakeLock" in navigator)) return;
  if (wakeLock && !wakeLock.released) return;
  // 失敗や解除が続いても、短時間に何度も取り直さない（間隔が空いたら自動で再試行）
  const now = Date.now();
  if (now - lastWakeLockTry < 3000) {
    setTimeout(() => {
      if (wakeLockNeeded() && !document.hidden) acquireWakeLock();
    }, 3000 - (now - lastWakeLockTry) + 50);
    return;
  }
  lastWakeLockTry = now;
  try {
    const sentinel = await navigator.wakeLock.request("screen");
    wakeLock = sentinel;
    // システム側で解除されたら、必要な間は自動で取り直す（アプリ開き直し後のスリープ対策）
    sentinel.addEventListener("release", () => {
      if (wakeLock === sentinel) wakeLock = null;
      if (wakeLockNeeded() && !document.hidden) setTimeout(acquireWakeLock, 1000);
    });
    if (currentSession) {
      sb.rpc("log_event", {
        p_session_id: currentSession.id, p_type: "wake_lock_acquired", p_detail: "",
      }).then(() => {}, () => {});
    }
  } catch (e) {
    console.warn("Wake Lock を取得できませんでした:", e);
  }
}

async function requestWakeLock() {
  wakeLockWanted = true;
  await acquireWakeLock();
}

async function releaseWakeLockSentinel() {
  if (wakeLock) {
    try { await wakeLock.release(); } catch (e) { /* すでに解除済みなら無視 */ }
    wakeLock = null;
  }
}

async function releaseWakeLock() {
  wakeLockWanted = false;
  // みまもり側が保持したい間は解放しない（役割切替直後などの競合対策）
  if (supWakeLockWanted) return;
  await releaseWakeLockSentinel();
}

/* みまもり側: 監視タブ表示中で、対象がサボらん中／停止中／休憩中
   （休憩終了・開始待ち含む）の間だけ Wake Lock を保持する */
function supWakeLockWantedFor(loggedIn, role, tab, active) {
  return !!(loggedIn && role && role !== "performer" && tab === "timer" && active);
}
function syncSupWakeLock() {
  if (!currentUser || !myProfile || myProfile.role === "performer") supLiveActive = false;
  supWakeLockWanted = supWakeLockWantedFor(
    !!(currentUser && myProfile), myProfile && myProfile.role, currentTab, supLiveActive);
  if (supWakeLockWanted) {
    if (!document.hidden) acquireWakeLock();
  } else if (!wakeLockWanted) {
    releaseWakeLockSentinel();
  }
}
// 裏から戻ったら、監視条件を満たしている間は取り直す
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) syncSupWakeLock();
});

document.addEventListener("visibilitychange", () => {
  if (!currentSession || !sb) return;
  const type = document.hidden ? "visibility_hidden" : "visibility_visible";
  sb.rpc("log_event", {
    p_session_id: currentSession.id, p_type: type, p_detail: "",
  }).then(() => {}, () => {});
  // 戻ってきたら Wake Lock とハートビートを立て直す
  if (!document.hidden && currentSession.status === "running") {
    requestWakeLock();
    sendHeartbeat();
  }
});

/* ---------- 管理者 ---------- */

$("btn-join").addEventListener("click", async () => {
  $("join-error").textContent = "";
  $("join-ok").textContent = "";
  const code = $("join-code").value.trim();
  if (!code) { $("join-error").textContent = "招待コードを入力してください。"; return; }
  const { error } = await sb.rpc("claim_pair_invite", { p_invite_code: code });
  if (error) { $("join-error").textContent = error.message; return; }
  $("join-ok").textContent = "ペア登録しました。";
  $("join-code").value = "";
  await loadSupervisor();
});

async function loadSupervisor() {
  // ペア一覧
  const { data: pairs } = await sb.from("pairs")
    .select("*").eq("supervisor_id", currentUser.id)
    .order("created_at", { ascending: true }).order("id", { ascending: true });
  const pairBox = $("pair-list-supervisor");
  let pairHtml = "";
  mainPerformerIds = new Set((pairs || []).filter((p) => p.is_main).map((p) => p.performer_id));
  for (const p of pairs || []) {
    const name = await profileName(p.performer_id);
    const role = await profileRole(p.performer_id);
    const badge = role === "performer"
      ? '<span class="badge good">接続</span>'
      : '<span class="badge warn">休止</span>';
    const mainBadge = p.is_main ? '<span class="badge main">メイン</span> ' : "";
    pairHtml += `<div class="row"><span class="pair-name">${esc(name)}</span><span class="pair-badges">${mainBadge}${badge} <button type="button" class="mini" data-remove-pair="${p.id}" data-name="${esc(name)}">解除</button></span></div>`;
  }
  pairBox.innerHTML = pairHtml ? `<h3 class="pair-head">サボらん人</h3>${pairHtml}` : "";
  attachRemovePairButtons(pairBox);

  // 履歴の人ごと切替（みまもってる人が2人以上のときだけ）
  const filterBox = $("sup-person-filter");
  const partners = [];
  for (const p of pairs || []) {
    if (!partners.some((x) => x.id === p.performer_id)) {
      partners.push({ id: p.performer_id, name: await profileName(p.performer_id) });
    }
  }
  if (supFilterPerformer && !partners.some((x) => x.id === supFilterPerformer)) {
    supFilterPerformer = "";
    localStorage.removeItem("mimamoru-sup-filter");
  }
  supPartners = partners;
  supPartnersLoaded = true;
  renderReserveTargetSelect();
  if (currentTab === "reserve") fetchSupReservations();
  filterBox.classList.toggle("hidden", partners.length < 2);
  filterBox.innerHTML = "";
  if (partners.length >= 2) {
    const sel = document.createElement("select");
    sel.className = "person-select";
    sel.setAttribute("aria-label", "表示する人を選ぶ");
    for (const opt of [...partners, { id: "", name: "全員" }]) {
      const o = document.createElement("option");
      o.value = opt.id;
      o.textContent = opt.name;
      sel.appendChild(o);
    }
    sel.value = supFilterPerformer || "";
    sel.addEventListener("change", async () => {
      saveSupPersonSelection(sel.value);
      supHistPage = 0;
      calState.sup.all = {};
      await refreshCalendar("sup");
      await loadSupervisor();
    });
    filterBox.appendChild(sel);
  }

  // RLS により、見られるのはペア相手のセッションだけ
  let sessionsQuery = sb.from("sessions").select("*").order("started_at", { ascending: false }).limit(100);
  if (supFilterPerformer) sessionsQuery = sessionsQuery.eq("performer_id", supFilterPerformer);
  const { data: filteredSessions } = await sessionsQuery;
  let sessions = filteredSessions || [];
  if (supFilterPerformer) {
    const { data: liveSessions } = await sb.from("sessions").select("*")
      .in("status", ["running", "paused"]).order("started_at", { ascending: false }).limit(50);
    // フィルター外の人の休憩中表示用に、直近の終了済みセッションも取り込む
    const { data: breakSessions } = await sb.from("sessions").select("*")
      .in("status", ["pending_approval", "approved"])
      .order("started_at", { ascending: false }).limit(50);
    const seen = new Set(sessions.map((s) => s.id));
    sessions = [...sessions,
      ...(liveSessions || []).filter((s) => !seen.has(s.id)),
      ...(breakSessions || []).filter((s) => !seen.has(s.id))];
    sessions.sort((a, b) => new Date(b.started_at) - new Date(a.started_at));
  }
  // 自分が作業した記録で「隠す」にしたものは、自分の画面に出さない（相手の画面には残る）
  const rows = (sessions || []).filter((s) => !(s.performer_id === currentUser.id && s.performer_hidden_at));

  const names = {};
  for (const s of rows) {
    if (!(s.performer_id in names)) names[s.performer_id] = await profileName(s.performer_id);
  }

  // 履歴の日付しぼり込み: 選んだ日は、その日の終わった記録を取り直す（いまの状態・承認待ちは通常どおり）
  let histDone = null;
  if (supHistDate) {
    const { d0, d1 } = dayRange(supHistDate);
    const { data: daySessions } = await sb.from("sessions")
      .select("*")
      .in("status", ["approved", "rejected", "abandoned"])
      .gte("started_at", d0).lt("started_at", d1)
      .order("started_at", { ascending: false }).limit(100);
    histDone = (daySessions || []).filter((s) => s.performer_id !== currentUser.id);
    for (const s of histDone) {
      if (!(s.performer_id in names)) names[s.performer_id] = await profileName(s.performer_id);
    }
  }

  // 離脱回数と時間: events からセッションごとに集計する
  const fmtDur = (sec) => {
    sec = Math.round(sec);
    if (sec < 60) return `${sec}秒`;
    const m = Math.floor(sec / 60);
    const rest = sec % 60;
    return rest > 0 ? `${m}分${rest}秒` : `${m}分`;
  };
  const leaveCounts = {};
  const evIds = [...new Set([...rows.map((s) => s.id), ...(histDone || []).map((s) => s.id)])];
  if (evIds.length > 0) {
    const { data: evs } = await sb.from("events")
      .select("session_id, type, detail, created_at")
      .in("session_id", evIds)
      .in("type", ["visibility_hidden", "visibility_visible", "gap_detected", "paused", "resumed"])
      .order("created_at", { ascending: true });
    const hiddenSince = {};
    const pauseSince = {};
    const fmtHM = (t) => {
      const d = new Date(t);
      return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    };
    for (const e of evs || []) {
      if (!leaveCounts[e.session_id]) leaveCounts[e.session_id] = { hidden: 0, hiddenSec: 0, gap: 0, gapSec: 0, pauses: 0, longPauses: 0, details: [] };
      const c = leaveCounts[e.session_id];
      if (e.type === "visibility_hidden") {
        c.hidden += 1;
        hiddenSince[e.session_id] = new Date(e.created_at).getTime();
      } else if (e.type === "visibility_visible") {
        if (hiddenSince[e.session_id]) {
          const sec = (new Date(e.created_at).getTime() - hiddenSince[e.session_id]) / 1000;
          if (sec > 30) {
            c.hidden -= 1; c.gap += 1; c.gapSec += sec;
            c.lastSabotageAt = new Date(e.created_at).getTime();
            c.details.push({ kind: "full", text: `サボり ${fmtHM(hiddenSince[e.session_id])}〜${fmtHM(e.created_at)}（${fmtDur(sec)}）` });
          } else {
            c.hiddenSec += sec;
            c.details.push({ kind: "screen", text: `離脱 ${fmtHM(hiddenSince[e.session_id])}〜${fmtHM(e.created_at)}（${fmtDur(sec)}）` });
          }
          delete hiddenSince[e.session_id];
        }
      } else if (e.type === "gap_detected") {
        if (c.lastSabotageAt && new Date(e.created_at).getTime() - c.lastSabotageAt < 180000) continue;
        c.gap += 1;
        const m = /約\s*(\d+)\s*秒/.exec(e.detail || "");
        const sec = m ? parseInt(m[1], 10) : 0;
        if (m) c.gapSec += sec;
        c.details.push({ kind: "full", text: `サボり ${fmtHM(e.created_at)}（約${fmtDur(sec)}）` });
      } else if (e.type === "paused") {
        c.pauses += 1;
        pauseSince[e.session_id] = { at: e.created_at, reason: e.detail || "" };
      } else if (e.type === "resumed") {
        const p = pauseSince[e.session_id];
        if (p) {
          if ((new Date(e.created_at).getTime() - new Date(p.at).getTime()) / 1000 > 180) c.longPauses += 1;
          c.details.push({ kind: "pause", text: `停止 ${fmtHM(p.at)}〜${fmtHM(e.created_at)}（理由：${p.reason}）` });
          delete pauseSince[e.session_id];
        }
      }
    }
    // 戻りの記録がない離脱（画面を離れたまま終了など）もチップに出す
    for (const [sid, since] of Object.entries(hiddenSince)) {
      const c = leaveCounts[sid];
      if (c) c.details.push({ kind: "screen", text: `離脱 ${fmtHM(since)}〜（戻り未記録）` });
    }
  }
  const leaveDetail = (s) => {
    const c = leaveCounts[s.id];
    if (!c || !c.details || c.details.length === 0) return "";
    const html = c.details
      .map((d) => `<span class="ld ld-${d.kind}">${esc(d.text)}</span>`)
      .join("");
    return `<div class="row-leave leave-details">${html}</div>`;
  };
  const gapNote = (s) => {
    // ハートビートの空白は events 側に gap_detected として残る。
    // 一覧では最終ハートビートからの経過で簡易表示する。
    if (s.status === "running" && s.last_heartbeat_at) {
      const sec = (Date.now() - new Date(s.last_heartbeat_at).getTime()) / 1000;
      if (sec > 90) return ' <span class="badge bad">離脱の可能性</span>';
    }
    return "";
  };
  const rowHtml = (s, withActions) => {
    const notes = gapNote(s).trim();
    return `
    <div class="tinted"${colorTint(s)}>
      <div class="row oneline">
        <span class="h-date">${esc(fmtDateTime(s.started_at))}</span>
        <span class="h-name">${esc(names[s.performer_id])}</span>
        <span class="h-task">${esc(s.task_name)}</span>
        <span class="h-right">${historyPill(s, leaveCounts[s.id])}${historyBadge(s)}${rankBadgeHtml(s, leaveCounts[s.id])}</span>
      </div>
      ${notes ? `<div class="row-leave">${notes}</div>` : ""}
      ${leaveDetail(s)}
    </div>`;
  };

  // 自分のセッションは自分で承認できない（仕様）ので、進行中・承認待ちはペア相手の分だけ出す
  const partnerRows = rows.filter((s) => s.performer_id !== currentUser.id);
  // 休憩中の表示: 直近のサイクル記録に break_started があれば休憩中。
  // 予定どおり休憩が終わった場合は、終了予定＋5分までは「開始待ち」として残す
  // （短い休憩を見逃さないため。次セット開始で新しいセッションが最新になり消える）。
  // ただし終了予定より前に break_ended が届いた場合（サイクルをやめる／
  // 長休憩終了／もう一度等で途中で終えた）は、もう休憩ではないので表示しない
  let breakRowsHtml = "";
  const shownBreak = new Set();
  const cycPending = partnerRows.filter((s) => ["pending_approval", "approved"].includes(s.status));
  if (cycPending.length > 0) {
    const { data: bev } = await sb.from("events")
      .select("session_id, type, detail, created_at")
      .in("session_id", cycPending.map((s) => s.id))
      .in("type", ["break_started", "break_ended"])
      .order("created_at", { ascending: true });
    const lastBreakStart = {};
    const lastBreakEvent = {};
    for (const e of bev || []) {
      lastBreakEvent[e.session_id] = e;
      if (e.type === "break_started") lastBreakStart[e.session_id] = e;
    }
    const nowMs = Date.now();
    for (const s of cycPending) {
      if (shownBreak.has(s.performer_id)) continue;
      const e = lastBreakStart[s.id];
      if (!e) continue;
      // その人の最新のセッションがこの記録でなければ、もう休憩ではない
      const newest = partnerRows.find((r) => r.performer_id === s.performer_id);
      if (!newest || newest.id !== s.id) continue;
      const mins = parseInt(e.detail || "", 10);
      const isLongBreak = /:long$/.test(e.detail || "");
      const startAt = new Date(e.created_at).getTime();
      const endAt = Number.isFinite(mins) ? startAt + mins * 60000 : startAt;
      if (nowMs > endAt + 5 * 60000) continue; // 終了予定＋5分を過ぎたら古い情報として消す
      const endedEvent = lastBreakEvent[s.id] && lastBreakEvent[s.id].type === "break_ended"
        ? lastBreakEvent[s.id] : null;
      const endedAt = endedEvent ? new Date(endedEvent.created_at).getTime() : null;
      // 終了予定より前に終わらせた（途中でやめた）ら表示しない。
      // 予定どおりの終了は端末側タイマーとサーバー記録の時刻差で数秒ずれるため、
      // 終了予定の10秒前までに届いたものだけを「途中でやめた」とみなす
      if (endedAt !== null && endedAt >= startAt && endedAt < endAt - 10000) continue;
      const breakEnded = endedEvent !== null || nowMs >= endAt;
      const breakLabel = breakEnded
        ? (isLongBreak ? "長休憩終了" : "休憩終了・開始待ち")
        : (isLongBreak ? "長休憩中" : "休憩中");
      shownBreak.add(s.performer_id);
      breakRowsHtml += `
    <div class="live-card live-row" style="--live-accent:#38bdf8">
      <div class="live-row-main">
        <svg class="timer-ring live-ring live-row-ring" width="64" height="64" viewBox="0 0 180 180">
          <circle class="track" cx="90" cy="90" r="80" fill="none" stroke-width="10"></circle>
          <circle class="prog live-prog" cx="90" cy="90" r="80" fill="none" stroke-width="10" stroke-linecap="butt" stroke-dasharray="502.65" stroke-dashoffset="502.65"></circle>
        </svg>
        <div class="live-row-meta">
          <div class="live-row-name"><span class="live-row-name-text">${esc(names[s.performer_id])}</span></div>
          <div class="live-row-sub">${breakLabel}</div>
        </div>
        <span class="live-row-time"><span class="break-remain live-row-remain" data-break-end="${breakEnded ? Math.min(endAt, nowMs) : endAt}" data-break-total="${mins * 60}">--:--</span></span>
      </div>
    </div>`;
    }
  }

  /* 監視カードの下に付ける「最近の記録」（タップで開閉、人ごとに記憶） */
  const recentOpen = new Set(JSON.parse(localStorage.getItem("mimamoru-recent-open") || "[]"));
  const recentHtml = (performerId) => {
    const items = rows
      .filter((x) => x.performer_id === performerId && ["approved", "rejected", "abandoned"].includes(x.status))
      .slice(0, 5);
    if (!items.length) return "";
    const open = recentOpen.has(performerId);
    const lines = items.map((x) => `
      <div class="recent-line">
        <span class="recent-when">${esc(fmtDateTime(x.started_at))}</span>
        <span class="recent-task">${esc(x.task_name)}</span>
        <span class="recent-right">${historyPill(x, leaveCounts[x.id])}${historyBadge(x)}${rankBadgeHtml(x, leaveCounts[x.id])}</span>
      </div>`).join("");
    return `
    <button type="button" class="recent-toggle" data-recent="${performerId}">最近の記録 ${open ? "▾" : "▸"}</button>
    <div class="recent-list${open ? "" : " hidden"}">${lines}</div>`;
  };

  const liveCardHtml = (s) => {
    const accent = sessionAccent(s) || "#ec4899";
    const c = leaveCounts[s.id];
    const details = c && c.details && c.details.length
      ? c.details.map((d) => `<span class="ld ld-${d.kind}">${esc(d.text)}</span>`).join("<br>")
      : "";
    const badges = gapNote(s).trim();
    const detailHtml = (details || badges)
      ? `<div class="live-detail">${badges ? `<div>${badges}</div>` : ""}${details}</div>` : "";
    const cycle = s.mode === "cycle" && s.set_index
      ? `サイクル ${s.set_index}/${s.total_sets || 4} セット目 ・ ` : "";
    return `
    <div class="live-card" style="--live-accent:${accent}">
      <div class="live-head"><span class="live-name">${esc(names[s.performer_id])}</span><span>${cycleBadge(s)}${badgeFor(s.status)}</span></div>
      <div class="timer-wrap live-wrap">
        <svg class="timer-ring live-ring" width="216" height="216" viewBox="0 0 180 180">
          <circle class="track" cx="90" cy="90" r="80" fill="none" stroke-width="3.5"></circle>
          <circle class="prog live-prog" cx="90" cy="90" r="80" fill="none" stroke-width="3.5" stroke-linecap="butt" stroke-dasharray="502.65" stroke-dashoffset="502.65"></circle>
        </svg>
        <div class="timer-time">
          <small class="live-end"></small>
          <span class="live-remain" data-started="${esc(s.started_at)}" data-paused-at="${esc(s.paused_at || "")}" data-pause-total="${s.pause_total_sec || 0}" data-target="${s.target_minutes}" data-status="${s.status}">--:--</span>
          <small>${esc(s.task_name)}</small>
        </div>
      </div>
      <p class="live-info">${cycle}目標 ${s.target_minutes}分</p>
      ${detailHtml}
      ${recentHtml(s.performer_id)}
    </div>`;
  };
  const liveRowHtml = (s) => {
    const accent = sessionAccent(s) || "#ec4899";
    const c = leaveCounts[s.id];
    const details = c && c.details && c.details.length
      ? c.details.map((d) => `<span class="ld ld-${d.kind}">${esc(d.text)}</span>`).join("<br>")
      : "";
    const badges = gapNote(s).trim();
    const detailHtml = (details || badges)
      ? `<div class="live-detail">${badges ? `<div>${badges}</div>` : ""}${details}</div>` : "";
    const cycle = s.mode === "cycle" && s.set_index
      ? `${s.set_index}/${s.total_sets || 4} セット目 ・ ` : "";
    return `
    <div class="live-card live-row" style="--live-accent:${accent}">
      <div class="live-row-main">
        <svg class="timer-ring live-ring live-row-ring" width="64" height="64" viewBox="0 0 180 180">
          <circle class="track" cx="90" cy="90" r="80" fill="none" stroke-width="10"></circle>
          <circle class="prog live-prog" cx="90" cy="90" r="80" fill="none" stroke-width="10" stroke-linecap="butt" stroke-dasharray="502.65" stroke-dashoffset="502.65"></circle>
        </svg>
        <div class="live-row-meta">
          <div class="live-row-name"><span class="live-row-name-text">${esc(names[s.performer_id])}</span><span class="live-row-badges">${cycleBadge(s)}${badgeFor(s.status)}</span></div>
          <div class="live-row-sub">${esc(s.task_name)}</div>
        </div>
        <span class="live-row-time"><span class="live-remain live-row-remain" data-started="${esc(s.started_at)}" data-paused-at="${esc(s.paused_at || "")}" data-pause-total="${s.pause_total_sec || 0}" data-target="${s.target_minutes}" data-status="${s.status}">--:--</span><span class="live-row-target">目標 ${s.target_minutes}分</span></span>
      </div>
      ${detailHtml}
      ${recentHtml(s.performer_id)}
    </div>`;
  };
  const live = partnerRows.filter((s) => ["running", "paused"].includes(s.status));
  // 監視タブ以外を見ている間に相手の状態が変わったら、タブに赤い点滅を出す
  const liveMap = {};
  for (const s of live) {
    const c = leaveCounts[s.id] || {};
    liveMap[s.id] = `${s.status}:${c.hidden || 0}:${c.gap || 0}`;
  }
  for (const pid of shownBreak) liveMap[`break:${pid}`] = "break";
  if (window.__lastLiveMap !== undefined && currentTab !== "timer") {
    // 開始・一時停止/再開・離脱だけ点滅。終了・中断（消える変化）は点滅しない
    const changed = Object.entries(liveMap).some(([id, sig]) => window.__lastLiveMap[id] !== sig);
    if (changed) document.querySelector('#tabbar .tab[data-tab="timer"]').classList.add("alerting");
  }
  window.__lastLiveMap = liveMap;
  const liveHtml = live.map(liveViewMode === "list" ? liveRowHtml : liveCardHtml).join("") + breakRowsHtml;
  $("live-list").innerHTML = liveHtml
    || '<p class="muted">いま進行中のセッションはありません。</p>';
  ensureLiveTicker();
  // 監視対象（サボらん中／停止中／休憩中・開始待ち）がいる間は画面をスリープさせない
  supLiveActive = live.length > 0 || shownBreak.size > 0;
  syncSupWakeLock();



  // みまもりの履歴はペア相手の分だけ（自分の記録はサボらん人側の履歴に出る）
  let done = histDone || rows.filter((s) => s.performer_id !== currentUser.id && ["approved", "rejected", "abandoned"].includes(s.status));
  if (supFilterPerformer) done = done.filter((s) => s.performer_id === supFilterPerformer);
  renderSupHistory(done, rowHtml);
  await refreshCalendar("sup");
}

/* みまもる人: 状態タブの表示切替（カード / リスト）。端末に記憶する */
let liveViewMode = localStorage.getItem("mimamoru-live-view") === "list" ? "list" : "card";
function syncLiveViewToggle() {
  document.querySelectorAll("[data-liveview]").forEach((b) => {
    b.classList.toggle("active", b.dataset.liveview === liveViewMode);
  });
}
document.querySelectorAll("[data-liveview]").forEach((b) => {
  b.addEventListener("click", () => {
    if (liveViewMode === b.dataset.liveview) return;
    liveViewMode = b.dataset.liveview;
    localStorage.setItem("mimamoru-live-view", liveViewMode);
    syncLiveViewToggle();

    loadSupervisor();
  });
});
syncLiveViewToggle();

/* 監視カードの「最近の記録」開閉（人ごとに端末へ記憶） */
$("live-list").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-recent]");
  if (!btn) return;
  const id = btn.dataset.recent;
  const open = new Set(JSON.parse(localStorage.getItem("mimamoru-recent-open") || "[]"));
  if (open.has(id)) open.delete(id); else open.add(id);
  localStorage.setItem("mimamoru-recent-open", JSON.stringify([...open]));
  const list = btn.nextElementSibling;
  const nowOpen = open.has(id);
  if (list) list.classList.toggle("hidden", !nowOpen);
  btn.textContent = `最近の記録 ${nowOpen ? "▾" : "▸"}`;
});

/* みまもる人: 状態タブの円と残り時間を1秒ごとに更新する */
let liveTicker = null;
function tickLiveRings() {
  document.querySelectorAll(".live-remain").forEach((el) => {
    const start = new Date(el.dataset.started).getTime();
    const end = el.dataset.status === "paused" && el.dataset.pausedAt
      ? new Date(el.dataset.pausedAt).getTime() : Date.now();
    const elapsed = Math.max(0, (end - start) / 1000 - Number(el.dataset.pauseTotal || 0));
    const total = Number(el.dataset.target) * 60;
    const remaining = total - elapsed;
    el.textContent = remaining > 0 ? fmtClock(remaining) : "00:00";
    const endEl = el.closest(".timer-time")?.querySelector(".live-end");
    if (endEl) endEl.textContent = el.dataset.status === "paused" ? "" : `${fmtEndTime(Date.now() + Math.max(0, remaining) * 1000)} 終了予定`;
    const card = el.closest(".live-card");
    const prog = card ? card.querySelector(".live-prog") : null;
    if (prog) prog.style.strokeDashoffset = String(CIRCUMFERENCE * (1 - Math.min(1, elapsed / total)));
  });
  document.querySelectorAll(".break-remain").forEach((el) => {
    const remaining = Math.max(0, (Number(el.dataset.breakEnd) - Date.now()) / 1000);
    const total = Number(el.dataset.breakTotal) || 1;
    el.textContent = fmtClock(remaining);
    const card = el.closest(".live-card");
    const prog = card ? card.querySelector(".live-prog") : null;
    if (prog) prog.style.strokeDashoffset = String(CIRCUMFERENCE * (1 - Math.min(1, 1 - remaining / total)));
  });
}
function ensureLiveTicker() {
  tickLiveRings();
  if (!liveTicker) liveTicker = setInterval(tickLiveRings, 1000);
}

/* みまもる人の実績: 10件ごとのページ送り＋長押し削除（みまもる人だけ） */
let supHistPage = 0;
let mainPerformerIds = new Set();
let supFilterPerformer = localStorage.getItem("mimamoru-sup-filter") || "";
// 旧・予約専用の相手選択は履歴・統計の選択へ統一したので、残っていたら消す（移行）
localStorage.removeItem("mimamoru-reserve-target");
let supPartners = [];
let supPartnersLoaded = false;
/* みまもり側の相手選択は履歴・統計・予約で共通（""=全員、端末保存は
   mimamoru-sup-filter のみ）。予約の対象はこの選択から決まる。
   相手1人のときはプルダウン非表示で、その人が予約対象になる。 */
function saveSupPersonSelection(id) {
  supFilterPerformer = id || "";
  if (supFilterPerformer) localStorage.setItem("mimamoru-sup-filter", supFilterPerformer);
  else localStorage.removeItem("mimamoru-sup-filter");
  syncReserveTargetId();
}
function syncReserveTargetId() {
  if (supPartnersLoaded && supPartners.length === 1) {
    reserveTargetId = supPartners[0].id;
  } else if (supFilterPerformer &&
      (!supPartnersLoaded || supPartners.some((p) => p.id === supFilterPerformer))) {
    reserveTargetId = supFilterPerformer;
  } else {
    reserveTargetId = ""; // 全員（予約は新規作成不可、一覧は全員分）
  }
}

function renderSupHistory(done, rowHtml) {
  const box = $("history-supervisor");
  if (!done.length) {
    box.innerHTML = supHistDate
      ? '<p class="muted">この日の記録はありません。</p>'
      : '<p class="muted">まだ記録がありません。</p>';
    return;
  }
  const per = 10;
  const pages = Math.ceil(done.length / per);
  if (supHistPage >= pages) supHistPage = pages - 1;
  if (supHistPage < 0) supHistPage = 0;
  const items = done.slice(supHistPage * per, supHistPage * per + per);
  let html = items.map((s) => `<div class="hist-item" data-hist="${s.id}" data-perf="${s.performer_id}">${rowHtml(s, false)}</div>`).join("");
  if (pages > 1) {
    html += `<div class="pager"><button type="button" class="mini" data-page="-1"${supHistPage === 0 ? " disabled" : ""}>前へ</button><span class="muted">${supHistPage + 1} / ${pages}</span><button type="button" class="mini" data-page="1"${supHistPage >= pages - 1 ? " disabled" : ""}>次へ</button></div>`;
  }
  const abandonedCount = done.filter((s) => s.status === "abandoned" && mainPerformerIds.has(s.performer_id)).length;
  if (abandonedCount > 0) {
    html += `<div class="pager"><span class="muted">中断の記録 ${abandonedCount}件</span><button type="button" class="mini" id="btn-del-abandoned">中断を全部消す</button></div>`;
  }
  box.innerHTML = html;
  for (const b of box.querySelectorAll("[data-page]")) {
    b.addEventListener("click", () => {
      supHistPage += Number(b.dataset.page);
      renderSupHistory(done, rowHtml);
    });
  }
  const bulk = $("btn-del-abandoned");
  if (bulk) {
    bulk.addEventListener("click", async () => {
      if (!window.confirm("中断の記録を全部消しますか？（自分の記録は自分の画面から隠すだけです）")) return;
      const { error } = await sb.rpc("delete_abandoned_sessions");
      if (error) { alert(`削除できませんでした: ${error.message}`); return; }
      const { error: herr } = await sb.rpc("hide_abandoned_sessions_as_performer");
      if (herr) { alert(`自分の記録を隠せませんでした: ${herr.message}`); return; }
      supHistPage = 0;
      await loadSupervisor();
    });
  }
  attachLongPressDelete(box);
}

function attachLongPressDelete(box) {
  for (const el of box.querySelectorAll("[data-hist]")) {
    let timer = null;
    let sx = 0, sy = 0;
    const cancel = () => { if (timer) { clearTimeout(timer); timer = null; } };
    el.addEventListener("pointerdown", (e) => {
      sx = e.clientX; sy = e.clientY;
      cancel();
      timer = setTimeout(async () => {
        timer = null;
        if (el.dataset.perf === currentUser.id) {
          // 自分が作業した記録は実削除できないので「自分の画面から隠す」だけ
          if (!window.confirm("この記録を自分の画面から隠しますか？（みまもる人の画面には残ります）")) return;
          const { error } = await sb.rpc("hide_session_as_performer", { p_session_id: el.dataset.hist });
          if (error) { alert(`隠せませんでした: ${error.message}`); return; }
        } else {
          if (!mainPerformerIds.has(el.dataset.perf)) return;
          if (!window.confirm("この記録を削除しますか？（元に戻せません）")) return;
          const { error } = await sb.rpc("delete_session_as_supervisor", { p_session_id: el.dataset.hist });
          if (error) { alert(`削除できませんでした: ${error.message}`); return; }
        }
        await loadSupervisor();
      }, 600);
    });
    el.addEventListener("pointerup", cancel);
    el.addEventListener("pointerleave", cancel);
    el.addEventListener("pointercancel", cancel);
    el.addEventListener("pointermove", (e) => {
      if (Math.abs(e.clientX - sx) > 10 || Math.abs(e.clientY - sy) > 10) cancel();
    });
    el.addEventListener("contextmenu", (e) => e.preventDefault());
  }
}

/* サボらん人の履歴: 長押しで「自分の画面から隠す」（実削除はしない） */
function attachLongPressHide(box) {
  for (const el of box.querySelectorAll("[data-hist-perf]")) {
    let timer = null;
    let sx = 0, sy = 0;
    const cancel = () => { if (timer) { clearTimeout(timer); timer = null; } };
    el.addEventListener("pointerdown", (e) => {
      sx = e.clientX; sy = e.clientY;
      cancel();
      timer = setTimeout(async () => {
        timer = null;
        if (!window.confirm("この記録を自分の画面から隠しますか？（みまもる人の画面には残ります）")) return;
        const { error } = await sb.rpc("hide_session_as_performer", { p_session_id: el.dataset.histPerf });
        if (error) { alert(`隠せませんでした: ${error.message}`); return; }
        await loadPerformer();
      }, 600);
    });
    el.addEventListener("pointerup", cancel);
    el.addEventListener("pointerleave", cancel);
    el.addEventListener("pointercancel", cancel);
    el.addEventListener("pointermove", (e) => {
      if (Math.abs(e.clientX - sx) > 10 || Math.abs(e.clientY - sy) > 10) cancel();
    });
    el.addEventListener("contextmenu", (e) => e.preventDefault());
  }
}

function subscribeRealtime() {
  if (realtimeChannel || !sb) return;
  let timer = null;
  const reload = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { loadSupervisor(); }, 500);
  };
  realtimeChannel = sb.channel("supervisor-dashboard")
    .on("postgres_changes", { event: "*", schema: "public", table: "sessions" }, reload)
    .on("postgres_changes", { event: "*", schema: "public", table: "events" }, reload)
    .subscribe();
  // 休憩中など、サーバー側に変化が起きない時間帯でも表示が古くならないよう30秒ごとに更新する
  setInterval(() => {
    if (document.hidden || !currentUser) return;
    const sup = $("view-supervisor");
    if (sup && !sup.classList.contains("hidden")) loadSupervisor();
  }, 30000);
}

/* ---------- テーマ切り替え（白⇔黒、端末に記憶） ---------- */
function applyTheme(theme) {
  const dark = theme === "dark";
  document.body.classList.toggle("dark", dark);
  $("btn-theme").textContent = dark ? "☀️ ライト" : "🌙 ダーク";
}
applyTheme(localStorage.getItem("pomodoro-theme") || "light");
$("btn-theme").addEventListener("click", () => {
  const next = document.body.classList.contains("dark") ? "light" : "dark";
  localStorage.setItem("pomodoro-theme", next);
  applyTheme(next);
});

/* ---------- タイマーの色（トップの丸で選択、端末に記憶。作業中は行ごと隠れる） ---------- */
function applyAccent(color) {
  document.body.style.setProperty("--accent", color);
  document.querySelectorAll(".accent-dot").forEach((d) =>
    d.classList.toggle("selected", d.dataset.accent === color));
}
/* ピンチ拡大・ダブルタップ拡大の防止（iOS Safari 向け） */
document.addEventListener("gesturestart", (e) => e.preventDefault());
document.addEventListener("dblclick", (e) => e.preventDefault(), { passive: false });
document.addEventListener("touchmove", (e) => {
  if (e.touches.length > 1 || document.body.classList.contains("locked")) e.preventDefault();
}, { passive: false });

applyAccent(localStorage.getItem("pomodoro-accent") || "#16a34a");
document.querySelectorAll(".accent-dot").forEach((d) =>
  d.addEventListener("click", () => {
    localStorage.setItem("pomodoro-accent", d.dataset.accent);
    applyAccent(d.dataset.accent);
  }));


/* 終了時の音の設定（選んだらその場で試し鳴らし） */
const SOUND_LABELS = { off: "無音", chime: "チャイム", bell: "ベル", alert: "アラート", bird: "さえずり", micro: "電子音", melody: "メロディ" };
function renderSoundChip() {
  const kind = localStorage.getItem("pomodoro-sound") || "chime";
  document.querySelectorAll(".sound-chip").forEach((el) => {
    el.textContent = `♪ ${SOUND_LABELS[kind] || kind}`;
  });
}
function toggleSoundMute() {
  const cur = localStorage.getItem("pomodoro-sound") || "chime";
  let next;
  if (cur === "off") {
    // 無音から戻すときは、前に使っていた音（なければチャイム）
    next = localStorage.getItem("pomodoro-sound-last") || "chime";
  } else {
    localStorage.setItem("pomodoro-sound-last", cur);
    next = "off";
  }
  localStorage.setItem("pomodoro-sound", next);
  const sel = $("sound-select");
  if (sel) sel.value = next;
  renderSoundChip();
  // 無音にしたら、鳴っている終了音も止める
  if (next === "off" && endAudioEl && !endAudioEl.paused) {
    endAudioEl.loop = false;
    try { endAudioEl.pause(); } catch (e) { /* noop */ }
  }
  // チカチカ中に切り替えたら、再生中のループ音にもすぐ反映する
  if (document.body.classList.contains("flashing")) {
    if (next === "off") {
      clearInterval(flashSoundTimer);
      flashSoundTimer = null;
      if (endAudioEl) { endAudioEl.loop = false; try { endAudioEl.pause(); } catch (e) { /* noop */ } }
    } else {
      playFlashSound();
    }
  }
}
document.querySelectorAll(".sound-chip").forEach((el) =>
  el.addEventListener("click", toggleSoundMute));

const soundSelect = $("sound-select");
if (soundSelect) {
  soundSelect.value = localStorage.getItem("pomodoro-sound") || "chime";
  soundSelect.addEventListener("change", () => {
    localStorage.setItem("pomodoro-sound", soundSelect.value);
    renderSoundChip();
    if (soundSelect.value === "off") {
      if (endAudioEl) { endAudioEl.loop = false; try { endAudioEl.pause(); } catch (e) { /* noop */ } }
      return;
    }
    playEndSound();
  });
}
renderSoundChip();

init();

/* ---------- モチベタブ ---------- */
let motibeLoading = false;
async function loadMotibe() {
  if (!currentUser || !myProfile || motibeLoading) return;
  motibeLoading = true;
  try {
    const performer = myProfile.role === "performer";
    let q = sb.from("sessions")
      .select("id, performer_id, started_at, ended_at, paused_at, status, pause_total_sec, performer_hidden_at")
      .in("status", COUNTED_STATUSES)
      .order("started_at", { ascending: false }).limit(3000);
    if (performer) q = q.eq("performer_id", currentUser.id).is("performer_hidden_at", null);
    const { data } = await q;
    let rows = data || [];
    if (!performer) {
      rows = rows.filter((s) => s.performer_id !== currentUser.id);
      if (supFilterPerformer) rows = rows.filter((s) => s.performer_id === supFilterPerformer);
    }
    // 離脱・サボり時間は集計前に取得し、全ての合計を netWorkedSec でそろえる
    const stats = {};
    const allIds = rows.map((s) => s.id);
    for (let i = 0; i < allIds.length; i += 200) {
      Object.assign(stats, await fetchLeaveStats(allIds.slice(i, i + 200)));
    }
    const byDay = {};
    let totalSec = 0;
    for (const s of rows) {
      const sec = netWorkedSec(s, stats[s.id]);
      totalSec += sec;
      const k = dayKeyLocal(s.started_at);
      byDay[k] = (byDay[k] || 0) + sec;
    }
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const keyOf = (d) => dayKeyLocal(d.toISOString());
    const todaySec = byDay[keyOf(today)] || 0;
    // 今週（日曜はじまり）と先週
    const sunday = weekStartDate(today);
    const weekDays = [];
    let weekSec = 0, lastWeekSec = 0;
    for (let i = 0; i < 7; i++) {
      const d = new Date(sunday.getFullYear(), sunday.getMonth(), sunday.getDate() + i);
      const sec = byDay[keyOf(d)] || 0;
      weekDays.push({ d, sec });
      weekSec += sec;
      const ld = new Date(d.getFullYear(), d.getMonth(), d.getDate() - 7);
      lastWeekSec += byDay[keyOf(ld)] || 0;
    }
    // 連続日数（現在と最長）
    let streak = 0;
    let cursor = todaySec > 0 ? today : new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
    while ((byDay[keyOf(cursor)] || 0) > 0) {
      streak += 1;
      cursor = new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate() - 1);
    }
    const dayKeys = Object.keys(byDay).filter((k) => byDay[k] > 0).sort();
    let longest = 0, run = 0, prev = null;
    for (const k of dayKeys) {
      const t = new Date(k + "T00:00:00").getTime();
      run = prev !== null && t - prev === 86400000 ? run + 1 : 1;
      if (run > longest) longest = run;
      prev = t;
    }
    // 減点なし回数（完了記録のうち直近500件）と今月の離脱・停止・サボり
    const doneIds = rows.filter((s) => s.status === "approved").slice(0, 500).map((s) => s.id);
    const monthRows = rows.filter((s) => {
      const d = new Date(s.started_at);
      return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth();
    });
    const statIds = rows.map((s) => s.id);
    let perfectCount = 0;
    let monthPerfect = 0;
    let perfectSec = 0;
    let monthPerfectSec = 0;
    const monthStat = { hidden: 0, hiddenSec: 0, gap: 0, pauses: 0, pauseSec: 0 };
    const allStat = { hidden: 0, hiddenSec: 0, gap: 0, pauses: 0, pauseSec: 0 };
    if (statIds.length > 0) {
      for (const s of rows) {
        if (s.status !== "approved") continue;
        const c = stats[s.id] || {};
        if (!c.hidden && !c.gap && !c.pauses) { perfectCount += 1; perfectSec += netWorkedSec(s, c); }
      }
      for (const s of rows) {
        const c = stats[s.id] || {};
        allStat.hidden += c.hidden || 0;
        allStat.hiddenSec += c.hiddenSec || 0;
        allStat.gap += c.gap || 0;
        allStat.pauses += c.pauses || 0;
        allStat.pauseSec += s.pause_total_sec || 0;
      }
      for (const s of monthRows) {
        const c = stats[s.id] || {};
        if (s.status === "approved" && !c.hidden && !c.gap && !c.pauses) { monthPerfect += 1; monthPerfectSec += netWorkedSec(s, c); }
        monthStat.hidden += c.hidden || 0;
        monthStat.hiddenSec += c.hiddenSec || 0;
        monthStat.gap += c.gap || 0;
        monthStat.pauses += c.pauses || 0;
        monthStat.pauseSec += s.pause_total_sec || 0;
      }
    }
    let saboPeriod = localStorage.getItem("mimamoru-sabo-period") || "month";
    if (saboPeriod === "all") saboPeriod = "month";
    const inPeriod = (s) => {
      if (saboPeriod === "all") return true;
      const d = new Date(s.started_at);
      if (saboPeriod === "year") return d.getFullYear() === today.getFullYear();
      return d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth();
    };
    const periodIds = new Set(rows.filter(inPeriod).map((s) => s.id));
    const gapByHour = new Array(48).fill(0);
    for (const id of Object.keys(stats)) {
      if (!periodIds.has(id)) continue;
      const c = stats[id];
      for (const h of (c.gapHours || [])) gapByHour[h] += 15;
      for (const h of (c.hiddenHours || [])) gapByHour[h] += 5;
      for (const h of (c.pauseHours || [])) gapByHour[h] += 3;
      for (const h of (c.longPauseHours || [])) gapByHour[h] += 2;
    }
    const focusByHour = new Array(48).fill(0);
    for (const s of rows) {
      if (s.status !== "approved" || !inPeriod(s)) continue;
      const c = stats[s.id] || {};
      if (!c.hidden && !c.gap && !c.pauses) focusByHour[slot30(s.started_at)] += netWorkedSec(s, c) / 60;
    }
    const rot = (arr) => arr.slice(12).concat(arr.slice(0, 12));
    const focusRot = rot(focusByHour);
    const gapRot = rot(gapByHour);
    const focusMax = Math.max(1, ...focusByHour);
    const focusPts = focusRot.map((v, h) => `${(20 + h / 47 * 880).toFixed(1)},${(90 - v / focusMax * 62).toFixed(1)}`).join(" ");
    const focusDots = focusRot.map((v, h) => v ? `<circle cx="${(20 + h / 47 * 880).toFixed(1)}" cy="${(90 - v / focusMax * 62).toFixed(1)}" r="2" class="sabo-dot" stroke="#38bdf8" stroke-width="1"><title>${Math.floor(((h + 12) % 48) / 2)}:${h % 2 ? "30" : "00"} ${Math.round(v)}分</title></circle>` : "").join("");
    const gridLines = Array.from({length: 25}, (_, hr) => { const x = (20 + hr * 2 / 47 * 880).toFixed(1); return `<line x1="${x}" y1="0" x2="${x}" y2="98" stroke="rgba(128,128,128,.25)" stroke-width="1"/><text x="${x}" y="110" font-size="9" fill="#9ca3af" text-anchor="middle">${(hr + 6) % 24}時</text>`; }).join("");
    const gapMax = Math.max(1, ...gapByHour);
    const gapPeak = gapRot.indexOf(Math.max(...gapRot));
    const gapPeakX = 20 + gapPeak / 47 * 880;
    const bubbleX = Math.min(Math.max(gapPeakX, 52), 868);
    const gapPeakMark = Math.max(...gapByHour) > 0 ? `<g><rect x="${(bubbleX - 36).toFixed(1)}" y="0" width="72" height="14" rx="7" fill="#ec4899"/><text x="${bubbleX.toFixed(1)}" y="10.5" font-size="8" fill="#fff" text-anchor="middle">🌵サボりやすい</text><polygon points="${(gapPeakX - 4).toFixed(1)},14 ${(gapPeakX + 4).toFixed(1)},14 ${gapPeakX.toFixed(1)},21" fill="#ec4899"/></g>` : "";
    const focusPeak = focusRot.indexOf(Math.max(...focusRot));
    const focusPeakX = 20 + focusPeak / 47 * 880;
    const focusBubbleX = Math.min(Math.max(focusPeakX, 52), 868);
    const focusPeakMark = Math.max(...focusByHour) > 0 ? `<g><rect x="${(focusBubbleX - 36).toFixed(1)}" y="0" width="72" height="14" rx="7" fill="#38bdf8"/><text x="${focusBubbleX.toFixed(1)}" y="10.5" font-size="8" fill="#fff" text-anchor="middle">🧠集中できてる</text><polygon points="${(focusPeakX - 4).toFixed(1)},14 ${(focusPeakX + 4).toFixed(1)},14 ${focusPeakX.toFixed(1)},21" fill="#38bdf8"/></g>` : "";
    const gapPts = gapRot.map((v, h) => `${(20 + h / 47 * 880).toFixed(1)},${(90 - v / gapMax * 62).toFixed(1)}`).join(" ");
    const gapDots = gapRot.map((v, h) => v ? `<circle cx="${(20 + h / 47 * 880).toFixed(1)}" cy="${(90 - v / gapMax * 62).toFixed(1)}" r="2" class="sabo-dot" stroke="#ec4899" stroke-width="1"><title>${Math.floor(((h + 12) % 48) / 2)}:${h % 2 ? "30" : "00"} ${v}点</title></circle>` : "").join("");
    const monthSec = rows.reduce((sum, s) => {
      const d = new Date(s.started_at);
      return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() ? sum + netWorkedSec(s, stats[s.id]) : sum;
    }, 0);
    const goals = loadGoals();
    const goalRows = [
      { key: "day", label: "今日", sec: todaySec, max: 1440 },
      { key: "week", label: "今週", sec: weekSec, max: 10080 },
      { key: "month", label: "今月", sec: monthSec, max: 44640 },
    ];
    const maxBar = Math.max(goals.day.min * 60, ...weekDays.map((w) => w.sec), 1);
    const dowLabel = ["日", "月", "火", "水", "木", "金", "土"];
    const diffSec = weekSec - lastWeekSec;
    const diffText = Math.abs(diffSec) < 60 ? "先週と同じ" : `先週より ${diffSec > 0 ? "+" : "-"}${fmtTotal(Math.abs(diffSec))}`;
    const onGoals = goalRows.filter((r) => goals[r.key].on);
    const goalHtml = !performer ? `
      <div class="card">
        <h2>今日の合計</h2>
        <div class="motibe-big">${fmtTotal(todaySec) || "0分"}</div>
      </div>` : onGoals.length === 0 ? "" : `
      <div class="card">
        <h2>目標</h2>
        ${onGoals.map((r) => {
          const g = goals[r.key];
          const pct = Math.min(100, Math.round(r.sec / (g.min * 60) * 100));
          return `<div class="goal-row">
            <div class="goal-head"><span>${r.label}</span><button type="button" class="goal-switch on" data-goal-off="${r.key}" aria-label="${r.label}の目標をオフにする"><i></i></button></div>
            <div class="motibe-bar"><i style="width:${pct}%"></i></div>
            <p class="note"><b>${fmtTotal(r.sec) || "0分"} / ${fmtTotal(g.min * 60)}</b>　${r.sec >= g.min * 60 ? "達成！🎉" : `あと${fmtTotal(g.min * 60 - r.sec)}で達成`}</p>
          </div>`;
        }).join("")}
      </div>`;
    $("motibe-body").innerHTML = `
      ${!performer && supPartners.length >= 2 ? `<div class="motibe-filter"><select id="motibe-person" class="person-select" aria-label="表示する人を選ぶ">${[...supPartners, { id: "", name: "全員" }].map((p) => `<option value="${p.id}"${p.id === (supFilterPerformer || "") ? " selected" : ""}>${esc(p.name)}</option>`).join("")}</select></div>` : ""}
      ${goalHtml}
      <div class="motibe-grid">
        <div class="card motibe-stat"><div class="motibe-big"><img class="streak-cactus" src="data:image/png;base64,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" alt=""> <span class="streak-num">${streak}日</span></div><div class="muted">連続</div></div>
        <div class="card motibe-stat"><div class="motibe-big"><span class="week-label">今週</span> <span class="week-time">${fmtTotal(weekSec) || "0分"}</span></div><div class="muted">${diffText}</div></div>
      </div>
      <div class="card">
        <h2 class="motibe-head">今週の記録 <button type="button" id="btn-week-start-motibe" class="mini">${weekStartDow() === 1 ? "月曜始まり" : "日曜始まり"}</button></h2>
        <div class="motibe-bars">${weekDays.map((w) => `<div class="motibe-col"><span class="motibe-val">${w.sec > 0 ? fmtTotal(w.sec) : ""}</span><div class="motibe-barv${keyOf(w.d) === keyOf(today) ? " today" : ""}" style="height:${Math.max(2, Math.round(w.sec / maxBar * 100))}%"></div><span class="motibe-dow">${dowLabel[w.d.getDay()]}</span></div>`).join("")}</div>
      </div>
      <div class="card record-card">
        <h2 class="motibe-head">サボリズム <span class="sabo-period">${[["month","月"],["year","年"]].map(([v,l]) => `<button type="button" class="mini sabo-period-btn${saboPeriod === v ? " on" : ""}" data-period="${v}">${l}</button>`).join("")}</span></h2>
        <div class="gap-scroll"><svg viewBox="0 0 920 114" style="width:920px;height:auto;display:block">${gridLines}
          <polyline points="${focusPts}" fill="none" stroke="#38bdf8" stroke-width="1" stroke-opacity="0.5" stroke-linejoin="round"/>
          <polyline points="${gapPts}" fill="none" stroke="#ec4899" stroke-width="1" stroke-opacity="0.5" stroke-linejoin="round"/>
          ${focusDots}${gapDots}${gapPeakMark}${focusPeakMark}
        </svg></div>
        <div class="gap-legend"><span class="legend-focus">● 集中できている</span><span class="legend-gap">● サボりやすい</span></div>
      </div>
      <div class="card record-card">
        <h2>今月の記録</h2>
        <div class="motibe-row"><span>合計</span><span>${fmtHMS(monthSec)} / ${monthRows.length}回</span></div>
        <div class="motibe-row perfect-row"><span>🌵完璧サボらん<span class="perfect-sub">（集中したタスク）</span></span><span>${fmtHMS(monthPerfectSec)} / ${monthPerfect}回</span></div>
        <div class="motibe-row"><span>離脱</span><span>${fmtHMS(monthStat.hiddenSec)} / ${monthStat.hidden}回</span></div>
        <div class="motibe-row"><span>停止</span><span>${fmtHMS(monthStat.pauseSec)} / ${monthStat.pauses}回</span></div>
        <div class="motibe-row"><span>サボり</span><span>${monthStat.gap}回</span></div>
      </div>
      <div class="card record-card">
        <h2>これまでの記録</h2>
        <div class="motibe-row"><span>累計</span><span>${fmtHMS(totalSec)} / ${rows.length}回</span></div>
        <div class="motibe-row perfect-row"><span>🌵完璧サボらん<span class="perfect-sub">（集中したタスク）</span></span><span>${fmtHMS(perfectSec)} / ${perfectCount}回</span></div>
        <div class="motibe-row"><span>最長連続</span><span>${longest}日</span></div>
        <div class="motibe-row"><span>離脱</span><span>${fmtHMS(allStat.hiddenSec)} / ${allStat.hidden}回</span></div>
        <div class="motibe-row"><span>停止</span><span>${fmtHMS(allStat.pauseSec)} / ${allStat.pauses}回</span></div>
        <div class="motibe-row"><span>サボり</span><span>${allStat.gap}回</span></div>
      </div>
`;
    document.querySelectorAll("[data-goal-off]").forEach((b) => b.addEventListener("click", () => { const gs = loadGoals(); gs[b.dataset.goalOff].on = false; localStorage.setItem("mimamoru-goals", JSON.stringify(gs)); showToast("設定でいつでもオンにできます"); loadMotibe(); }));
    document.querySelectorAll(".sabo-period-btn").forEach((b) => b.addEventListener("click", () => { localStorage.setItem("mimamoru-sabo-period", b.dataset.period); loadMotibe(); }));
    const gapScroll = document.querySelector(".gap-scroll");
    if (gapScroll) {
      let hintStop = false;
      const stopHint = () => { hintStop = true; };
      gapScroll.addEventListener("touchstart", stopHint, { once: true, passive: true });
      gapScroll.addEventListener("pointerdown", stopHint, { once: true });
      setTimeout(() => {
        if (hintStop) return;
        const max = gapScroll.scrollWidth - gapScroll.clientWidth;
        const start = performance.now();
        const step = (t) => {
          if (hintStop) return;
          const p = Math.min(1, (t - start) / 16000);
          gapScroll.scrollLeft = max * (p < 0.5 ? p * 2 : (1 - p) * 2) * 0.6;
          if (p < 1) requestAnimationFrame(step);
          
        };
        requestAnimationFrame(step);
      }, 600);
    }
    const wsBtn = $("btn-week-start-motibe");
    if (wsBtn) wsBtn.addEventListener("click", () => { toggleWeekStart(); loadMotibe(); });
    const personSel = $("motibe-person");
    if (personSel) personSel.addEventListener("change", async () => {
      saveSupPersonSelection(personSel.value);
      supHistPage = 0;
      calState.sup.all = {};
      loadMotibe();
      await refreshCalendar("sup");
      await loadSupervisor();
    });
  } finally {
    motibeLoading = false;
  }
}

function syncWeekStartNote() {
  const el = $("week-start-note");
  if (el) el.textContent = (weekStartDow() === 1 ? "月曜" : "日曜") + " ›";
}
async function toggleWeekStart() {
  localStorage.setItem("mimamoru-week-start", weekStartDow() === 1 ? "0" : "1");
  syncWeekStartNote();
  renderCalendar("perf");
  renderCalendar("sup");
  renderReserveAt(); // 予約ミニカレンダーも週の始まりに合わせ直す
}
$("btn-week-start")?.addEventListener("click", toggleWeekStart);
syncWeekStartNote();

function loadGoals() {
  const def = { day: { on: true, min: 60 }, week: { on: true, min: 300 }, month: { on: false, min: 1200 } };
  try {
    const saved = JSON.parse(localStorage.getItem("mimamoru-goals") || "null");
    if (saved) for (const k of Object.keys(def)) if (saved[k]) def[k] = { on: !!saved[k].on, min: saved[k].min || def[k].min };
  } catch (e) { /* 壊れていたら初期値 */ }
  return def;
}

/* 目標設定（設定タブ、サボらんのみ） */
let goalDraft = null;
const GOAL_DEFS = [
  { key: "day", label: "今日の目標", max: 1440 },
  { key: "week", label: "今週の目標", max: 10080 },
  { key: "month", label: "今月の目標", max: 44640 },
];
function renderGoalEditor() {
  const g = goalDraft || loadGoals();
  $("goal-editor").innerHTML = GOAL_DEFS.map((d) => {
    const v = g[d.key];
    const hh = Math.floor(v.min / 60), mm = v.min % 60;
    return `<div class="goal-row${v.on ? "" : " off"}">
      <div class="goal-head"><span>${d.label}</span><button type="button" class="goal-switch${v.on ? " on" : ""}" data-goal-draft-toggle="${d.key}" aria-label="${d.label}のオンオフ"><i></i></button></div>
      ${v.on ? `<div class="goal-input"><input type="number" min="0" inputmode="numeric" data-goal-h="${d.key}" value="${hh}"><span>時間</span><input type="number" min="0" max="59" inputmode="numeric" data-goal-m="${d.key}" value="${mm}"><span>分</span></div>` : ""}
    </div>`;
  }).join("");
  document.querySelectorAll("[data-goal-draft-toggle]").forEach((b) => b.addEventListener("click", () => {
    syncGoalDraft();
    goalDraft[b.dataset.goalDraftToggle].on = !goalDraft[b.dataset.goalDraftToggle].on;
    renderGoalEditor();
  }));
}
function syncGoalDraft() {
  if (!goalDraft) goalDraft = loadGoals();
  for (const d of GOAL_DEFS) {
    const hEl = document.querySelector(`[data-goal-h="${d.key}"]`);
    const mEl = document.querySelector(`[data-goal-m="${d.key}"]`);
    if (hEl && mEl) goalDraft[d.key].min = (parseInt(hEl.value, 10) || 0) * 60 + (parseInt(mEl.value, 10) || 0);
  }
}
$("btn-goal-edit")?.addEventListener("click", () => {
  goalDraft = loadGoals();
  renderGoalEditor();
  $("goal-edit-card")?.classList.remove("hidden");
  setSettingsListHidden(true);
  window.scrollTo({ top: 0 });
});
$("btn-goal-save").addEventListener("click", () => {
  syncGoalDraft();
  for (const d of GOAL_DEFS) {
    const v = goalDraft[d.key];
    if (v.on && (v.min < 1 || v.min > d.max)) {
      alert(`${d.label}は1分〜${fmtTotal(d.max * 60)}の範囲で入力してください。`);
      return;
    }
  }
  localStorage.setItem("mimamoru-goals", JSON.stringify(goalDraft));
  goalDraft = null;
  showToast("保存しました");
  $("goal-edit-card")?.classList.add("hidden");
  setSettingsListHidden(false);
  window.scrollTo({ top: 0 });
});
$("btn-goal-back").addEventListener("click", () => {
  syncGoalDraft();
  if (goalDraft && JSON.stringify(goalDraft) !== JSON.stringify(loadGoals())) {
    if (!window.confirm("保存されていません。変更を破棄して戻りますか？")) return;
  }
  goalDraft = null;
  $("goal-edit-card")?.classList.add("hidden");
  setSettingsListHidden(false);
  window.scrollTo({ top: 0 });
});

function fmtHMS(sec) {
  sec = Math.round(sec || 0);
  const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = sec % 60;
  if (h > 0) return `${h}時間${m}分${s}秒`;
  if (m > 0) return `${m}分${s}秒`;
  return `${s}秒`;
}

$("btn-delete-account")?.addEventListener("click", async () => {
  if (!window.confirm("アカウントと記録・ペアが全部消えます。\n戻れませんが、リセットしますか？")) return;
  if (!window.confirm("本当に削除しますか？")) return;
  const { error } = await sb.rpc("delete_my_account");
  if (error) { alert(`削除できませんでした: ${error.message}`); return; }
  currentTab = "timer";
  stopTimers();
  supLiveActive = false;
  supWakeLockWanted = false;
  await releaseWakeLock();
  if (realtimeChannel) { sb.removeChannel(realtimeChannel); realtimeChannel = null; }
  await sb.auth.signOut();
  alert("アカウントを削除しました。");
});

$("btn-done-ok").addEventListener("click", () => $("done-modal").classList.add("hidden"));

/* ---------- 予約（サボらん側・みまもり側ともサーバー保存） ----------
   どちらも create_reservation RPC でサーバーに予約を入れる（サボらん側は
   自分宛て、みまもり側は相手を選んで相手宛て）。そのためサボらん側で
   作った予約もみまもり側の一覧に見える。
   サボらん側は自分宛てのサーバー予約を定期取得し、一覧表示・発火判定する。
   発火したら delete_reservation で消す。
   旧仕様の端末保存（localStorage）の予約は、読み込み時にサーバーへ
   移行して端末から消す（移行に失敗した分は端末に残して次回再試行）。
   予約時刻の1分前から、5秒開始カウントダウンと全く同じタイマー中画面で
   準備する（円の中は開始までの残り mm:ss、リングは60秒に対する残り割合）。
   キャンセル不可トグルをオンにした予約は、サボらん側では逃げられない
   （一覧からも準備中も編集・キャンセルできない）。オフの予約はサボらん側でも
   編集・キャンセルできる（編集は自分が作った予約のみで、新規作成＋旧予約
   削除。キャンセルは delete_reservation）。みまもり側は、選択中の相手の
   サーバー予約なら誰が作ったものでも、キャンセル不可でも編集・キャンセル
   できる（編集は新規作成＋旧予約削除）。
   時刻になったらそのまま予約時のタイマー設定で自動開始する。
   アプリを閉じている間・裏では動けないため、開いた瞬間に判定する。
   遅れて開いた分は「○分遅刻（離脱扱い）」と表示する（サーバー記録への
   離脱イベント追加は未実装で、表示のみ）。
   重なる予約（開始〜終了予定が重なるもの）は作れない。フロントの
   チェックに加え、サーバー側 create_reservation でも対象者ごとに
   直列化して重なりを拒否する（同時作成競合対策、編集時は旧予約を除外）。
   実行中タイマーの終了予定＋10分より前に始まる予約も作れない。 */
const RESERVE_KEY = "mimamoru-reservations";
const RESERVE_PREP_MS = 60 * 1000;
const RESERVE_EXPIRE_MS = 3 * 60 * 60 * 1000; // 3時間以上過ぎた予約は古いものとして消す
let prepReserveId = null;
let editingReserveId = null; // 編集中の予約ID（null=新規）
let editingReserveTargetId = ""; // みまもり側で編集中の予約の相手（プルダウン変更に影響されないため）
let reserveFormTargetId = ""; // フォームを開いた時点の予約対象（新規・編集共通）
let reserveFormTargetName = ""; // 相手一覧の更新で名前が引けなくなっても見出しに残すため
let firingReserveId = null;
let serverReservations = []; // サボらん側: 自分宛てのサーバー予約（正規化済み）
let supServerReservations = []; // みまもり側: 選択中の相手（全員のときは全員分）のサーバー予約
let reserveTargetId = supFilterPerformer || ""; // みまもり側で予約する相手（共通選択から syncReserveTargetId で決まる。""=全員）
let reserveFetchSeq = 0; // 相手を切り替えたときの古い取得結果を捨てるため
let supReserveError = ""; // みまもり側の一覧取得エラー表示
const firedServerReserveIds = new Set(); // 発火済み（削除失敗時に再取得で復活させない）
let reserveMigrationPromise = null; // 端末保存予約のサーバー移行（同時実行を防ぐ）
let reserveMigrationUid = "";

/* 旧仕様の端末保存予約（サーバー移行の読み込み専用。新規予約はサーバー保存） */
function loadReservations() {
  try {
    const list = JSON.parse(localStorage.getItem(RESERVE_KEY) || "[]");
    if (!Array.isArray(list)) return [];
    return list
      .filter((r) => r && r.id && Number.isFinite(new Date(r.at).getTime()))
      .map((r) => ({ ...r, cancelable: r.cancelable === true }))
      .sort((x, y) => new Date(x.at) - new Date(y.at));
  } catch (e) { return []; }
}
function saveReservations(list) {
  try {
    if (list.length === 0) localStorage.removeItem(RESERVE_KEY);
    else localStorage.setItem(RESERVE_KEY, JSON.stringify(list));
  } catch (e) { /* 保存できなくても続行 */ }
}
function removeLocalReservation(id) {
  saveReservations(loadReservations().filter((r) => r.id !== id));
}
/* 端末保存の予約をサーバーへ移行する。成功した分だけ端末から消し、
   失敗した分は端末に残す（次回の取得時に再試行される）。 */
function migrateLocalReservations(uid) {
  if (reserveMigrationPromise) {
    return reserveMigrationUid === uid
      ? reserveMigrationPromise
      : reserveMigrationPromise.then(() => migrateLocalReservations(uid));
  }
  if (loadReservations().length === 0) return Promise.resolve();
  reserveMigrationUid = uid;
  const promise = (async () => {
    for (const r of loadReservations()) {
      if (!currentUser || currentUser.id !== uid) return; // アカウントが変わったら残りは次回
      try {
        const { error } = await sb.rpc("create_reservation", {
          p_performer: uid,
          p_at: new Date(r.at).toISOString(),
          p_config: { ...(r.settings || {}), cancelable: r.cancelable === true },
        });
        if (error) throw error;
        removeLocalReservation(r.id);
      } catch (e) {
        console.error("端末保存予約のサーバー移行に失敗しました（端末に残します）:", e);
      }
    }
  })();
  reserveMigrationPromise = promise;
  const clear = () => {
    if (reserveMigrationPromise === promise) {
      reserveMigrationPromise = null;
      reserveMigrationUid = "";
    }
  };
  promise.then(clear, clear);
  return promise;
}
/* サーバーの reservations 行を、一覧・発火判定で使う形にそろえる */
function normalizeServerReservation(row) {
  return {
    id: row.id,
    at: row.at,
    settings: row.config || {},
    // config に cancelable がない既存のサーバー予約は不可として扱う
    cancelable: !!(row.config && row.config.cancelable === true),
    server: true,
    createdBy: row.created_by,
    performerId: row.performer_id,
  };
}
function isSupervisorRole() {
  return !!(myProfile && myProfile.role !== "performer");
}
function reservePartnerName(id) {
  const partner = supPartners.find((p) => p.id === id);
  return partner ? partner.name : "";
}
/* みまもり側は新規・編集ともフォーム見出しに対象名を出す（全員表示で
   編集しても、スクロール後に誰の予約か分かるように）。 */
function updateReserveFormTitle() {
  const title = $("reserve-form-title");
  if (!title) return;
  const base = editingReserveId ? "予約を編集" : "新規予約";
  if (isSupervisorRole() && reserveFormTargetId) {
    const name = reservePartnerName(reserveFormTargetId) || reserveFormTargetName;
    if (name) reserveFormTargetName = name;
    title.textContent = name ? `${base}（${name}）` : base;
  } else {
    title.textContent = base;
  }
}
/* サボらん側の全予約（サーバーのみ）を開始順に */
function allReservations() {
  return [...serverReservations]
    .sort((x, y) => new Date(x.at) - new Date(y.at));
}
/* サボらん側: 自分宛てのサーバー予約を取得して一覧・発火判定に反映する */
async function fetchServerReservations() {
  if (!sb || !currentUser || !myProfile || myProfile.role !== "performer") return;
  const uid = currentUser.id;
  try {
    await migrateLocalReservations(uid); // 旧・端末保存分を先にサーバーへ移す
    if (!currentUser || currentUser.id !== uid) return;
    const { data, error } = await sb.from("reservations")
      .select("*").eq("performer_id", uid).order("at", { ascending: true });
    if (error) throw error;
    if (!currentUser || currentUser.id !== uid) return;
    serverReservations = (data || [])
      .filter((r) => r && r.id && Number.isFinite(new Date(r.at).getTime())
        && !firedServerReserveIds.has(r.id))
      .map(normalizeServerReservation);
    renderReserveList();
    checkReservations();
  } catch (e) {
    console.error("サーバー予約の取得に失敗しました:", e);
  }
}
/* みまもり側: 選択中の相手のサーバー予約を取得する（相手が自分で作った分も含む）。
   全員が選ばれているときは、みまもっている全員分をまとめて表示する。 */
async function fetchSupReservations() {
  if (!sb || !currentUser || !isSupervisorRole()) return;
  if (!supPartnersLoaded) return; // 相手一覧が来たら loadSupervisor 側で取り直す
  syncReserveTargetId();
  if (supPartners.length === 0) {
    supServerReservations = [];
    supReserveError = "";
    renderReserveList();
    return;
  }
  const target = reserveTargetId; // ""=全員
  const seq = ++reserveFetchSeq;
  try {
    let query = sb.from("reservations").select("*").order("at", { ascending: true });
    query = target
      ? query.eq("performer_id", target)
      : query.in("performer_id", supPartners.map((p) => p.id));
    const { data, error } = await query;
    if (error) throw error;
    if (seq !== reserveFetchSeq || target !== reserveTargetId) return; // 相手切替後の古い結果は捨てる
    supServerReservations = (data || [])
      .filter((r) => r && r.id && Number.isFinite(new Date(r.at).getTime()))
      .map(normalizeServerReservation);
    supReserveError = "";
  } catch (e) {
    console.error("予約の取得に失敗しました:", e);
    if (seq !== reserveFetchSeq || target !== reserveTargetId) return;
    supReserveError = "予約を取得できませんでした。";
  }
  renderReserveList();
}
/* みまもり側の相手プルダウン（履歴・統計と共通の選択。相手2人以上の時だけ表示。
   「全員」も選べて全員分の予約一覧を見られるが、予約対象にはできないので
   全員が選ばれている間は新規予約ボタンを押せなくする） */
function renderReserveTargetSelect() {
  const box = $("reserve-person-filter");
  if (!box) return;
  const sup = isSupervisorRole();
  box.classList.toggle("hidden", !sup);
  if (!sup) { box.innerHTML = ""; $("btn-reserve-new").disabled = false; return; }
  if (!supPartnersLoaded) {
    box.innerHTML = '<p class="muted">読み込み中…</p>';
    $("btn-reserve-new").disabled = true;
    return;
  }
  syncReserveTargetId();
  updateReserveFormTitle();
  $("btn-reserve-new").disabled = !reserveTargetId;
  if (supPartners.length === 0) {
    box.innerHTML = '<p class="muted">みまもる相手がいません。登録タブでペアを作ってください。</p>';
    return;
  }
  if (supPartners.length === 1) {
    box.classList.add("hidden");
    box.innerHTML = "";
    return;
  }
  const all = !supFilterPerformer;
  box.innerHTML = `<select id="reserve-person" class="person-select" aria-label="予約する相手を選ぶ">${
    supPartners.map((p) => `<option value="${esc(p.id)}"${p.id === supFilterPerformer ? " selected" : ""}>${esc(p.name)}</option>`).join("")
  }<option value=""${all ? " selected" : ""}>全員</option></select>`;
  $("reserve-person").addEventListener("change", async (e) => {
    saveSupPersonSelection(e.target.value);
    supServerReservations = [];
    supReserveError = "";
    supHistPage = 0;
    calState.sup.all = {};
    closeReserveForm();
    renderReserveList();
    // 履歴・統計側の表示と予約一覧（loadSupervisor 内で取得）も新しい選択に合わせる
    await loadSupervisor();
  });
}
function captureTimerSettings() {
  return {
    task: $("task-name").value,
    mode: $("task-mode").value,
    sets: $("task-sets").value,
    minutes: $("task-minutes").value, minutesCustom: $("task-minutes-custom").value,
    focus: $("task-focus-minutes").value, focusCustom: $("task-focus-custom").value,
    brk: $("task-break-minutes").value, brkCustom: $("task-break-custom").value,
    longbrk: $("task-longbreak").value, longbrkCustom: $("task-longbreak-custom").value,
    sound: localStorage.getItem("pomodoro-sound") || "chime",
    accent: localStorage.getItem("pomodoro-accent") || "",
  };
}
/* 予約ページのタスク設定: タイマー画面と同じ項目を予約ページ内で決める。
   初期値は現在のタイマー設定。ここで変えてもタイマー画面の設定は変わらない。 */
function captureReserveSettings() {
  const selected = document.querySelector(".reserve-accent-dot.selected");
  return {
    task: $("reserve-task-name").value,
    mode: $("reserve-task-mode").value,
    sets: $("reserve-task-sets").value,
    minutes: $("reserve-task-minutes").value, minutesCustom: $("reserve-task-minutes-custom").value,
    focus: $("reserve-task-focus-minutes").value, focusCustom: $("reserve-task-focus-custom").value,
    brk: $("reserve-task-break-minutes").value, brkCustom: $("reserve-task-break-custom").value,
    longbrk: $("reserve-task-longbreak").value, longbrkCustom: $("reserve-task-longbreak-custom").value,
    sound: $("reserve-sound-select").value,
    accent: selected ? selected.dataset.reserveAccent : "",
  };
}
function fillReserveForm(d) {
  if (!d) return;
  const set = (id, v) => { if (v != null && v !== "") $(id).value = v; };
  set("reserve-task-name", d.task); set("reserve-task-mode", d.mode);
  set("reserve-task-sets", parseInt(d.sets, 10) >= 2 ? d.sets : "2");
  set("reserve-task-minutes", d.minutes); set("reserve-task-minutes-custom", d.minutesCustom);
  set("reserve-task-focus-minutes", d.focus); set("reserve-task-focus-custom", d.focusCustom);
  set("reserve-task-break-minutes", d.brk); set("reserve-task-break-custom", d.brkCustom);
  set("reserve-task-longbreak", d.longbrk); set("reserve-task-longbreak-custom", d.longbrkCustom);
  set("reserve-sound-select", d.sound);
  selectReserveAccent(d.accent || localStorage.getItem("pomodoro-accent") || "#16a34a");
  $("reserve-task-name").dispatchEvent(new Event("input")); // 文字数警告を合わせる
  syncReserveModeRows();
  syncReserveCustomInputs();
  syncReservePresetChips();
  updateReservePreview();
}
function syncReserveModeRows() {
  const cycle = $("reserve-task-mode").value === "cycle";
  $("reserve-cycle-settings").classList.toggle("hidden", !cycle);
  $("reserve-single-minutes-row").classList.toggle("hidden", cycle);
}
const RESERVE_CUSTOM_PAIRS = [
  ["reserve-task-focus-minutes", "reserve-task-focus-custom"],
  ["reserve-task-break-minutes", "reserve-task-break-custom"],
  ["reserve-task-longbreak", "reserve-task-longbreak-custom"],
  ["reserve-task-minutes", "reserve-task-minutes-custom"],
];
function syncReserveCustomInputs() {
  for (const [s, c] of RESERVE_CUSTOM_PAIRS) $(c).classList.toggle("hidden", $(s).value !== "custom");
}
/* 予約の色ドット→プレビュー円タイマーの色（日付・時刻はテーマカラー）。
   白は薄いグレー、黒は濃いグレー（ダークでは背景に沈まない明るさ）に寄せる。 */
function applyReserveAccentColor(color) {
  const t = THEME_COLORS.find((c) => c.main === color) || themeColorById("green");
  const wrap = $("reserve-preview-wrap");
  if (!wrap || !t) return;
  const ring = t.id === "white" ? "#cbd5e1" : t.id === "black" ? "#404040" : t.main;
  const ringBright = t.id === "white" ? "#e2e8f0" : t.id === "black" ? "#a3a3a3" : t.main;
  wrap.style.setProperty("--reserve-ring", ring);
  wrap.style.setProperty("--reserve-ring-bright", ringBright);
}
/* 予約プレビュー円: タイマーメニューと同じくタスク時間を表示し、
   サイクルのときだけセット数も出す。終了時の音チップも追従する。 */
function updateReservePreview() {
  const text = $("reserve-preview-text");
  if (!text) return;
  const cycle = $("reserve-task-mode").value === "cycle";
  const mins = cycle
    ? readMinutes("reserve-task-focus-minutes", "reserve-task-focus-custom")
    : readMinutes("reserve-task-minutes", "reserve-task-minutes-custom");
  text.textContent = validMinutes(mins) ? fmtClock(mins * 60) : "--:--";
  const sets = $("reserve-preview-sets");
  sets.textContent = cycle ? `${$("reserve-task-sets").value}セット` : "";
  sets.classList.toggle("hidden", !cycle);
  const kind = $("reserve-sound-select").value;
  $("reserve-preview-sound").textContent = `♪ ${SOUND_LABELS[kind] || kind}`;
  $("reserve-task-plus").disabled = validMinutes(mins) && mins >= 180;
  $("reserve-task-minus").disabled = validMinutes(mins) && mins <= 1;
}
/* 円の外側 左＋・右−: タスク時間を5分キリ番で増減する（1〜180分）。
   セレクトにある分数はそのまま選び、無い分数はカスタムに入れる。 */
function stepReserveTaskMinutes(dir) {
  const cycle = $("reserve-task-mode").value === "cycle";
  const selId = cycle ? "reserve-task-focus-minutes" : "reserve-task-minutes";
  const customId = cycle ? "reserve-task-focus-custom" : "reserve-task-minutes-custom";
  const cur = readMinutes(selId, customId);
  const base = validMinutes(cur) ? cur : 25;
  let next = dir > 0 ? (Math.floor(base / 5) + 1) * 5 : (Math.ceil(base / 5) - 1) * 5;
  next = Math.min(180, Math.max(1, next));
  const sel = $(selId);
  if ([...sel.options].some((o) => o.value === String(next))) {
    sel.value = String(next);
  } else {
    sel.value = "custom";
    $(customId).value = String(next);
  }
  syncReserveCustomInputs();
  syncReservePresetChips();
  updateReservePreview();
}
function selectReserveAccent(color) {
  const valid = THEME_COLORS.some((c) => c.main === color) ? color : "#16a34a";
  document.querySelectorAll(".reserve-accent-dot").forEach((el) =>
    el.classList.toggle("selected", el.dataset.reserveAccent === valid));
  applyReserveAccentColor(valid);
}
function reservePresetMatches(p) {
  let on = $("reserve-task-mode").value === p.mode && $("reserve-task-longbreak").value === p.longBreak;
  if (on && p.sound) on = $("reserve-sound-select").value === p.sound;
  if (on && p.task) on = $("reserve-task-name").value.trim() === p.task;
  if (on && p.mode === "single") on = $("reserve-task-minutes").value === p.minutes;
  if (on && p.mode === "cycle") {
    on = $("reserve-task-sets").value === p.sets
      && $("reserve-task-focus-minutes").value === p.focus
      && $("reserve-task-break-minutes").value === p.breakMin;
  }
  return on;
}
function syncReservePresetChips() {
  document.querySelectorAll("[data-reserve-preset]").forEach((chip) => {
    chip.classList.toggle("on", reservePresetMatches(presets[Number(chip.dataset.reservePreset)]));
  });
}
function applyReservePreset(p) {
  if (p.task) { $("reserve-task-name").value = p.task; $("reserve-task-name").dispatchEvent(new Event("input")); }
  $("reserve-task-mode").value = p.mode;
  $("reserve-task-longbreak").value = p.longBreak;
  $("reserve-task-minutes").value = p.minutes;
  $("reserve-task-sets").value = p.sets;
  $("reserve-task-focus-minutes").value = p.focus;
  $("reserve-task-break-minutes").value = p.breakMin;
  if (p.sound) $("reserve-sound-select").value = p.sound;
  syncReserveModeRows();
  syncReserveCustomInputs();
  syncReservePresetChips();
  updateReservePreview();
}
function renderReservePresetChips() {
  const row = $("reserve-preset-row");
  if (!row) return;
  row.innerHTML = "";
  presets.forEach((p, i) => {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "preset-chip";
    chip.dataset.reservePreset = String(i);
    chip.textContent = p.name;
    chip.addEventListener("click", () => applyReservePreset(presets[i]));
    row.appendChild(chip);
  });
  syncReservePresetChips();
}
/* 予約タブを開いたとき: 初回だけ現在のタイマー設定を初期値に入れる。
   2回目以降は予約ページで決めた設定をそのまま残す（プリセット名だけ最新化）。 */
function openReservePanel() {
  const panel = $("panel-reserve");
  if (!panel) return;
  if (!panel.dataset.formReady) {
    panel.dataset.formReady = "1";
    renderReservePresetChips();
    fillReserveForm(captureTimerSettings());
  } else {
    renderReservePresetChips();
  }
}
$("reserve-task-mode").addEventListener("change", () => { syncReserveModeRows(); syncReservePresetChips(); updateReservePreview(); });
$("reserve-task-sets").addEventListener("change", () => { syncReservePresetChips(); updateReservePreview(); });
$("reserve-task-name").addEventListener("input", () => {
  syncReservePresetChips();
  if (charLen($("reserve-task-name").value.trim()) <= 20) $("reserve-error").textContent = "";
});
$("reserve-sound-select").addEventListener("change", () => { syncReservePresetChips(); updateReservePreview(); });
for (const [s, c] of RESERVE_CUSTOM_PAIRS) {
  $(s).addEventListener("change", () => { syncReserveCustomInputs(); syncReservePresetChips(); updateReservePreview(); });
  $(c).addEventListener("input", () => { syncReservePresetChips(); updateReservePreview(); });
}
/* プレビュー円の音チップ: タイマー画面と同じく無音⇄直前の音を切り替える
   （予約の終了時の音セレクトに反映するだけ。タイマー側の設定は変えない） */
$("reserve-preview-sound").addEventListener("click", (e) => {
  const sel = $("reserve-sound-select");
  if (sel.value === "off") {
    sel.value = e.currentTarget.dataset.lastSound || "chime";
  } else {
    e.currentTarget.dataset.lastSound = sel.value;
    sel.value = "off";
  }
  syncReservePresetChips();
  updateReservePreview();
});
document.querySelectorAll(".reserve-accent-dot").forEach((d) =>
  d.addEventListener("click", () => selectReserveAccent(d.dataset.reserveAccent)));
$("reserve-task-plus").addEventListener("click", () => stepReserveTaskMinutes(1));
$("reserve-task-minus").addEventListener("click", () => stepReserveTaskMinutes(-1));
attachLimit($("reserve-task-name"), 20);
function applyTimerSettings(d) {
  if (!d) return;
  const set = (id, v) => { if (v != null && v !== "") $(id).value = v; };
  set("task-name", d.task); set("task-mode", d.mode);
  set("task-sets", parseInt(d.sets, 10) >= 2 ? d.sets : "2");
  set("task-minutes", d.minutes); set("task-minutes-custom", d.minutesCustom);
  set("task-focus-minutes", d.focus); set("task-focus-custom", d.focusCustom);
  set("task-break-minutes", d.brk); set("task-break-custom", d.brkCustom);
  set("task-longbreak", d.longbrk); set("task-longbreak-custom", d.longbrkCustom);
  if (d.sound) {
    localStorage.setItem("pomodoro-sound", d.sound);
    $("sound-select").value = d.sound;
    renderSoundChip();
  }
  if (d.accent) {
    localStorage.setItem("pomodoro-accent", d.accent);
    document.body.style.setProperty("--accent", d.accent);
    document.querySelectorAll(".accent-dot").forEach((el) =>
      el.classList.toggle("selected", el.dataset.accent === d.accent));
  }
  syncModeRows();
  syncCustomInputs();
  saveFormState();
  updatePreview();
  syncPresetChips();
}
function reserveSummary(r) {
  const d = r.settings || {};
  const task = (d.task || "").trim() || "勉強";
  const mins = d.mode === "cycle"
    ? (d.focus === "custom" ? d.focusCustom : d.focus)
    : (d.minutes === "custom" ? d.minutesCustom : d.minutes);
  const mode = d.mode === "cycle" ? `サイクル${d.sets || "?"}セット・${mins || "?"}分` : `${mins || "?"}分`;
  return `${task} / ${mode}`;
}
function reserveTaskName(r) {
  return ((r.settings || {}).task || "").trim() || "勉強";
}
function reserveModeSummary(r) {
  const d = r.settings || {};
  const mins = d.mode === "cycle"
    ? (d.focus === "custom" ? d.focusCustom : d.focus)
    : (d.minutes === "custom" ? d.minutesCustom : d.minutes);
  return d.mode === "cycle" ? `サイクル${d.sets || "?"}セット・${mins || "?"}分` : `${mins || "?"}分`;
}
function fmtReserveDate(iso) {
  const d = new Date(iso);
  const dow = ["日", "月", "火", "水", "木", "金", "土"][d.getDay()];
  return `${d.getMonth() + 1}/${d.getDate()}（${dow}）`;
}
function fmtReserveTime(iso) {
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}
function reserveAccent(r) {
  const c = (r.settings || {}).accent;
  return ACCENT_PALETTE.includes(c) ? c : "#ec4899";
}
function fmtReserveAt(iso) {
  const d = new Date(iso);
  const dow = ["日", "月", "火", "水", "木", "金", "土"][d.getDay()];
  return `${d.getMonth() + 1}/${d.getDate()}（${dow}）${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}
/* 予約の所要時間（分）: タスク時間×セット数＋間休憩×(セット数-1)＋長休憩。
   1回はタスク時間＋長休憩。設定が壊れていたら null。 */
function reserveSettingMinutes(d, key, customKey) {
  if (!d) return null;
  const v = d[key] === "custom" ? parseInt(d[customKey], 10) : parseInt(d[key], 10);
  return validMinutes(v) ? v : null;
}
function reserveDurationMin(settings) {
  const d = settings || {};
  const longBreak = reserveSettingMinutes(d, "longbrk", "longbrkCustom");
  if (longBreak == null) return null;
  if (d.mode === "cycle") {
    const sets = Math.min(6, Math.max(2, parseInt(d.sets, 10) || 2));
    const focus = reserveSettingMinutes(d, "focus", "focusCustom");
    const brk = reserveSettingMinutes(d, "brk", "brkCustom");
    if (focus == null || brk == null) return null;
    return sets * focus + (sets - 1) * brk + longBreak;
  }
  const minutes = reserveSettingMinutes(d, "minutes", "minutesCustom");
  if (minutes == null) return null;
  return minutes + longBreak;
}
function reserveRange(atMs, settings) {
  const durMin = reserveDurationMin(settings);
  if (!Number.isFinite(atMs) || durMin == null) return null;
  return { start: atMs, end: atMs + durMin * 60000 };
}
/* 実行中タイマーとの重なりチェック: 予約開始が「終了予定＋10分」より
   前なら作れない（休憩の押し忘れ等のズレ吸収）。終了予定は実行中
   セッションと、サイクル全体のサーバー記録（cycle_states。休憩中・
   残りセット分も含む）の遅い方を使う。記録が無い相手（旧バージョン）
   は実行中セッションチェックのみ。 */
const RESERVE_RUNNING_MARGIN_MS = 10 * 60 * 1000;
/* 実行中/停止中セッションの終了予定（ms）。停止中は paused_at 時点で
   止めた残りが今から進む想定。残り0以下は今。壊れた行は null。 */
function runningSessionEndMs(s, nowMs) {
  if (!s) return null;
  const start = new Date(s.started_at).getTime();
  const targetSec = Number(s.target_minutes) * 60;
  if (!Number.isFinite(start) || !Number.isFinite(targetSec) || targetSec <= 0) return null;
  const ref = s.status === "paused" && s.paused_at
    ? new Date(s.paused_at).getTime() : nowMs;
  if (!Number.isFinite(ref)) return null;
  const elapsedSec = Math.max(0, (ref - start) / 1000 - (Number(s.pause_total_sec) || 0));
  const remainingSec = targetSec - elapsedSec;
  return nowMs + Math.max(0, remainingSec) * 1000;
}
/* 重なる場合は終了予定（ms）、重ならない/セッションなしは null。
   終了予定+10分ちょうどの開始は可。 */
function reserveRunningConflictEndMs(atMs, session, nowMs) {
  const endMs = runningSessionEndMs(session, nowMs);
  if (endMs == null || !Number.isFinite(atMs)) return null;
  return atMs < endMs + RESERVE_RUNNING_MARGIN_MS ? endMs : null;
}
/* 対象サボらん人の実行中/停止中セッション最新1件。取得失敗・なしは null
   （予約機能自体は止めない）。 */
async function fetchRunningSession(targetId) {
  if (!sb || !targetId) return null;
  try {
    const { data, error } = await sb.from("sessions")
      .select("started_at, target_minutes, status, paused_at, pause_total_sec")
      .eq("performer_id", targetId)
      .in("status", ["running", "paused"])
      .order("started_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) throw error;
    return data || null;
  } catch (e) {
    console.error("実行中セッションの取得に失敗しました（重なりチェックを省略）:", e);
    return null;
  }
}
/* 終了予定（ms）に対して重なる場合はその終了予定、重ならない場合は null。
   終了予定+10分ちょうどの開始は可。過去の終了予定は無視する。 */
function reserveEndConflictMs(atMs, endMs, nowMs) {
  if (!Number.isFinite(atMs) || !Number.isFinite(endMs) || endMs <= nowMs) return null;
  return atMs < endMs + RESERVE_RUNNING_MARGIN_MS ? endMs : null;
}
/* 対象サボらん人のサイクル全体の終了予定（cycle_states）。取得失敗・
   記録なし・終了予定を過ぎている場合は null（予約機能自体は止めない）。 */
async function fetchCycleStateEndMs(targetId) {
  if (!sb || !targetId) return null;
  try {
    const { data, error } = await sb.from("cycle_states")
      .select("ends_at")
      .eq("performer_id", targetId)
      .maybeSingle();
    if (error) throw error;
    if (!data || !data.ends_at) return null;
    const endMs = new Date(data.ends_at).getTime();
    return Number.isFinite(endMs) && endMs > Date.now() ? endMs : null;
  } catch (e) {
    console.error("サイクル状態の取得に失敗しました（重なりチェックを省略）:", e);
    return null;
  }
}
/* みまもり側は、選択中の相手のサーバー予約なら誰が作ったものでも
   キャンセル不可でも編集・キャンセル可（相手が自分で作った分も含む）。
   サボらん側はキャンセル可の予約だけ（編集は自分が作った予約のみ、
   みまもりが作った予約はキャンセルのみ可）。 */
function isMyServerReservation(r) {
  return !!(r.server && currentUser && r.createdBy === currentUser.id);
}
function isPartnerReservation(r) {
  return !!(r.server && r.performerId &&
    supPartners.some((p) => p.id === r.performerId) &&
    (!reserveTargetId || r.performerId === reserveTargetId));
}
function canEditReservation(r) {
  return isSupervisorRole() ? isPartnerReservation(r) : (r.cancelable && isMyServerReservation(r));
}
function canCancelReservation(r) {
  return isSupervisorRole() ? isPartnerReservation(r) : !!r.cancelable;
}
function renderReserveList() {
  const box = $("reserve-list");
  if (!box) return;
  const sup = isSupervisorRole();
  // みまもり側は選択中の相手（全員なら全員分）のサーバー予約、サボらん側は自分宛てのサーバー予約
  const list = sup ? supServerReservations : allReservations();
  const errHtml = sup && supReserveError ? `<p class="error">${esc(supReserveError)}</p>` : "";
  if (list.length === 0) {
    box.innerHTML = errHtml;
    return;
  }
  const nowMs = Date.now();
  box.innerHTML = errHtml + list.map((r) => `
    <div class="reserve-card${r.cancelable ? "" : " reserve-card-locked"}">
      <div class="reserve-card-ring" style="border-color:${reserveAccent(r)}">${esc(fmtReserveTime(r.at))}</div>
      <div class="reserve-card-main">
        <div class="reserve-card-task">${esc(reserveTaskName(r))}</div>
        <div class="reserve-card-sub">${sup && supPartners.length >= 2 && !reserveTargetId
          ? `${esc((supPartners.find((p) => p.id === r.performerId) || {}).name || "")}・` : ""}${esc(fmtReserveDate(r.at))} ${esc(reserveModeSummary(r))}</div>
        <div class="reserve-card-actions">
          ${new Date(r.at).getTime() < nowMs
            ? '<span class="badge overdue">予約時間過ぎてる</span>' : ""}
          ${r.cancelable ? "" : '<span class="badge theme">サボれない</span>'}
          ${!sup && r.server && r.createdBy && currentUser && r.createdBy !== currentUser.id
            ? '<span class="badge main">みまもりから</span>' : ""}
          ${canEditReservation(r)
            ? `<button type="button" class="mini" data-reserve-edit="${esc(r.id)}">編集</button>` : ""}
          ${canCancelReservation(r)
            ? `<button type="button" class="mini" data-reserve-del="${esc(r.id)}">削除</button>` : ""}
        </div>
      </div>
    </div>`).join("");
  box.querySelectorAll("[data-reserve-edit]").forEach((b) =>
    b.addEventListener("click", () => openReserveForm(b.dataset.reserveEdit)));
  box.querySelectorAll("[data-reserve-del]").forEach((b) =>
    b.addEventListener("click", () => cancelReservation(b.dataset.reserveDel)));
}
/* キャンセル不可トグル: オン=不可（逃げられない）、オフ=可 */
function setReserveCancelToggle(cancelable) {
  const btn = $("reserve-cancelable");
  btn.classList.toggle("on", !cancelable);
  btn.setAttribute("aria-pressed", String(!cancelable));
}
$("reserve-cancelable").addEventListener("click", () => {
  setReserveCancelToggle($("reserve-cancelable").classList.contains("on"));
});
function defaultReserveAt() {
  const d = new Date(Date.now() + 30 * 60000);
  d.setMinutes(Math.ceil(d.getMinutes() / 5) * 5, 0, 0);
  return d;
}
/* 予約開始時刻UI: 日付チップ＋ミニカレンダー＋大きな時刻（数字入力可）。
   reserveAtDate が選択中の日時（秒は0）。 */
let reserveAtDate = defaultReserveAt();
let reserveCalOpen = false;
let reserveCalYear = reserveAtDate.getFullYear();
let reserveCalMonth = reserveAtDate.getMonth();
let reserveTimeInvalid = false;
const RESERVE_WEEKDAYS = ["日", "月", "火", "水", "木", "金", "土"];
/* 開始3分前を切った予約は作れない（新規・編集とも）。
   ちょうど3分前は可。過去時刻もここに含まれる。 */
const RESERVE_MIN_LEAD_MS = 3 * 60000;
function reserveAtTooSoon(atMs, nowMs = Date.now()) {
  return atMs < nowMs + RESERVE_MIN_LEAD_MS;
}
function reservePad2(n) { return String(n).padStart(2, "0"); }
function reserveSameDay(a, b) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}
function reserveAddDays(d, days) {
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate() + days,
    d.getHours(), d.getMinutes(), 0, 0);
  return x;
}
/* 数字入力のパース: "1530"→15:30、"930"→9:30、"15:30"も可。無効なら null */
function parseReserveTimeInput(raw) {
  const s = String(raw || "").trim();
  let h, m;
  const colon = s.match(/^(\d{1,2}):(\d{2})$/);
  if (colon) { h = Number(colon[1]); m = Number(colon[2]); }
  else if (/^\d{3,4}$/.test(s)) {
    h = Number(s.slice(0, s.length - 2));
    m = Number(s.slice(-2));
  } else return null;
  if (h > 23 || m > 59) return null;
  return { h, m };
}
function renderReserveAt() {
  const box = $("reserve-at-box");
  if (!box) return;
  const today = new Date();
  const chipDays = [
    { label: "今日", date: reserveAddDays(today, 0) },
    { label: "明日", date: reserveAddDays(today, 1) },
    { label: "明後日", date: reserveAddDays(today, 2) },
  ];
  const inChips = chipDays.some((c) => reserveSameDay(c.date, reserveAtDate));
  $("reserve-date-chips").innerHTML = chipDays.map((c, i) =>
    `<button type="button" class="reserve-date-chip${reserveSameDay(c.date, reserveAtDate) ? " on" : ""}" data-reserve-chip="${i}">${c.label} ${c.date.getMonth() + 1}/${c.date.getDate()}</button>`
  ).join("") +
    `<button type="button" class="reserve-date-chip${inChips ? "" : " on"}" id="reserve-chip-more" aria-expanded="${reserveCalOpen}">カレンダー</button>`;
  $("reserve-date-chips").querySelectorAll("[data-reserve-chip]").forEach((b) =>
    b.addEventListener("click", () => {
      const c = chipDays[Number(b.dataset.reserveChip)];
      reserveAtDate = new Date(c.date.getFullYear(), c.date.getMonth(), c.date.getDate(),
        reserveAtDate.getHours(), reserveAtDate.getMinutes(), 0, 0);
      reserveCalOpen = false;
      reserveTimeInvalid = false;
      renderReserveAt();
    }));
  $("reserve-chip-more").addEventListener("click", toggleReserveCal);
  // ミニカレンダー
  $("reserve-cal").classList.toggle("hidden", !reserveCalOpen);
  if (reserveCalOpen) {
    $("reserve-cal-title").textContent = `${reserveCalYear}年${reserveCalMonth + 1}月`;
    const thisMonth = today.getFullYear() * 12 + today.getMonth();
    $("reserve-cal-prev").disabled = reserveCalYear * 12 + reserveCalMonth <= thisMonth;
    const first = new Date(reserveCalYear, reserveCalMonth, 1);
    const daysInMonth = new Date(reserveCalYear, reserveCalMonth + 1, 0).getDate();
    // 曜日見出しと配置は週の始まり設定（日曜／月曜）に合わせる
    const startDow = weekStartDow();
    $("reserve-cal-week").innerHTML = Array.from({ length: 7 }, (_, i) => {
      const dow = (startDow + i) % 7;
      return `<span class="${dow === 0 ? "sun" : dow === 6 ? "sat" : ""}">${RESERVE_WEEKDAYS[dow]}</span>`;
    }).join("");
    const firstOffset = (first.getDay() - startDow + 7) % 7;
    let html = "";
    for (let i = 0; i < firstOffset; i++) html += '<span class="reserve-cal-empty"></span>';
    for (let day = 1; day <= daysInMonth; day++) {
      const d = new Date(reserveCalYear, reserveCalMonth, day);
      const past = d < new Date(today.getFullYear(), today.getMonth(), today.getDate());
      const cls = ["reserve-cal-day",
        d.getDay() === 0 ? "sun" : d.getDay() === 6 ? "sat" : "",
        reserveSameDay(d, today) ? "today" : "",
        reserveSameDay(d, reserveAtDate) ? "on" : "",
        past ? "past" : ""].filter(Boolean).join(" ");
      html += `<button type="button" class="${cls}" data-reserve-cal-day="${day}"${past ? " disabled" : ""}>${day}</button>`;
    }
    $("reserve-cal-grid").innerHTML = html;
    $("reserve-cal-grid").querySelectorAll("[data-reserve-cal-day]").forEach((b) =>
      b.addEventListener("click", () => {
        reserveAtDate = new Date(reserveCalYear, reserveCalMonth, Number(b.dataset.reserveCalDay),
          reserveAtDate.getHours(), reserveAtDate.getMinutes(), 0, 0);
        reserveTimeInvalid = false;
        renderReserveAt();
      }));
  }
  // 時刻表示（入力中は上書きしない）
  const input = $("reserve-time-input");
  if (document.activeElement !== input) {
    input.value = `${reservePad2(reserveAtDate.getHours())}:${reservePad2(reserveAtDate.getMinutes())}`;
  }
  input.classList.toggle("invalid", reserveTimeInvalid);
  const selectedAccent = document.querySelector(".reserve-accent-dot.selected");
  applyReserveAccentColor(selectedAccent
    ? selectedAccent.dataset.reserveAccent
    : (localStorage.getItem("pomodoro-accent") || "#16a34a"));
  const summary = $("reserve-at-summary");
  $("reserve-at-date-text").textContent =
    `${reserveAtDate.getMonth() + 1}/${reserveAtDate.getDate()}(${RESERVE_WEEKDAYS[reserveAtDate.getDay()]})`;
  summary.setAttribute("aria-expanded", String(reserveCalOpen));
  summary.classList.toggle("past", reserveAtTooSoon(reserveAtDate.getTime()));
  $("reserve-at-box").classList.toggle("past", reserveAtTooSoon(reserveAtDate.getTime()));
}
/* 「カレンダー」チップと日付表示（⏱12/21(月)）共通の開閉 */
function toggleReserveCal() {
  reserveCalOpen = !reserveCalOpen;
  if (reserveCalOpen) {
    reserveCalYear = reserveAtDate.getFullYear();
    reserveCalMonth = reserveAtDate.getMonth();
  }
  renderReserveAt();
}
function setReserveAt(date) {
  reserveAtDate = new Date(date.getFullYear(), date.getMonth(), date.getDate(),
    date.getHours(), date.getMinutes(), 0, 0);
  reserveCalOpen = false;
  reserveCalYear = reserveAtDate.getFullYear();
  reserveCalMonth = reserveAtDate.getMonth();
  reserveTimeInvalid = false;
  renderReserveAt();
}
function stepReserveAt(minutes) {
  reserveAtDate = new Date(reserveAtDate.getTime() + minutes * 60000);
  reserveAtDate.setSeconds(0, 0);
  reserveTimeInvalid = false;
  renderReserveAt();
}
/* 分±は5分キリ番へ: ＋は次のキリ番（03:27→03:30、03:30→03:35）、
   −は前のキリ番（03:27→03:25、03:30→03:25）。日付の繰り上がり/下がりは
   setMinutes が処理する（23:58＋→翌0:00、0:02−→前日23:55）。 */
function snapReserveMinute(date, dir) {
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate(),
    date.getHours(), date.getMinutes(), 0, 0);
  const rest = d.getMinutes() % 5;
  // −で分が0〜4のときは前時の55分へ（0:02→前日23:55、0:00→前日23:55）
  const delta = dir > 0
    ? (rest === 0 ? 5 : 5 - rest)
    : (d.getMinutes() < 5 ? -(d.getMinutes() + 5) : -(rest === 0 ? 5 : rest));
  d.setMinutes(d.getMinutes() + delta);
  return d;
}
function stepReserveMinute(dir) {
  reserveAtDate = snapReserveMinute(reserveAtDate, dir);
  reserveTimeInvalid = false;
  renderReserveAt();
}
$("reserve-at-summary").addEventListener("click", toggleReserveCal);
$("reserve-hour-minus").addEventListener("click", () => stepReserveAt(-60));
$("reserve-hour-plus").addEventListener("click", () => stepReserveAt(60));
$("reserve-min-minus").addEventListener("click", () => stepReserveMinute(-1));
$("reserve-min-plus").addEventListener("click", () => stepReserveMinute(1));
$("reserve-cal-prev").addEventListener("click", () => {
  reserveCalMonth--;
  if (reserveCalMonth < 0) { reserveCalMonth = 11; reserveCalYear--; }
  renderReserveAt();
});
$("reserve-cal-next").addEventListener("click", () => {
  reserveCalMonth++;
  if (reserveCalMonth > 11) { reserveCalMonth = 0; reserveCalYear++; }
  renderReserveAt();
});
/* 時刻の数字入力: タップで全選択、1530 と打つと 15:30 になる */
$("reserve-time-input").addEventListener("focus", (e) => e.target.select());
$("reserve-time-input").addEventListener("input", (e) => {
  const digits = e.target.value.replace(/\D/g, "").slice(0, 4);
  e.target.value = digits.length >= 3
    ? `${digits.slice(0, digits.length - 2)}:${digits.slice(-2)}` : digits;
  reserveTimeInvalid = false;
  e.target.classList.remove("invalid");
});
$("reserve-time-input").addEventListener("keydown", (e) => {
  if (e.key === "Enter") e.target.blur();
});
$("reserve-time-input").addEventListener("blur", (e) => {
  const parsed = parseReserveTimeInput(e.target.value);
  if (!parsed) {
    reserveTimeInvalid = true;
    e.target.classList.add("invalid");
    return;
  }
  reserveTimeInvalid = false;
  reserveAtDate = new Date(reserveAtDate.getFullYear(), reserveAtDate.getMonth(),
    reserveAtDate.getDate(), parsed.h, parsed.m, 0, 0);
  renderReserveAt();
});
renderReserveAt();
/* フォームを開いたまま開始3分前を切ったら、その場で赤点滅に切り替える */
setInterval(() => {
  const past = reserveAtTooSoon(reserveAtDate.getTime());
  const summary = $("reserve-at-summary");
  if (summary) summary.classList.toggle("past", past);
  const box = $("reserve-at-box");
  if (box) box.classList.toggle("past", past);
}, 1000);
/* フォームを開く。editId があればその予約を編集、なければ新規 */
function openReserveForm(editId) {
  if (!editId && isSupervisorRole() && !reserveTargetId) return; // 全員・相手なしでは新規予約できない
  openReservePanel();
  $("reserve-error").textContent = "";
  if (editId) {
    const r = (isSupervisorRole() ? supServerReservations : serverReservations)
      .find((x) => x.id === editId);
    if (!r || !canEditReservation(r)) { renderReserveList(); return; }
    editingReserveId = r.id;
    editingReserveTargetId = r.performerId || "";
    reserveFormTargetId = editingReserveTargetId;
    reserveFormTargetName = isSupervisorRole() ? reservePartnerName(reserveFormTargetId) : "";
    setReserveAt(new Date(r.at));
    fillReserveForm(r.settings || {});
    setReserveCancelToggle(r.cancelable);
    updateReserveFormTitle();
    $("btn-reserve-add").textContent = "保存する";
  } else {
    editingReserveId = null;
    editingReserveTargetId = "";
    reserveFormTargetId = isSupervisorRole() ? reserveTargetId : (currentUser && currentUser.id) || "";
    reserveFormTargetName = isSupervisorRole() ? reservePartnerName(reserveFormTargetId) : "";
    setReserveAt(defaultReserveAt());
    setReserveCancelToggle(true); // 初期はオフ（キャンセル可）
    updateReserveFormTitle();
    $("btn-reserve-add").textContent = "予約する";
  }
  $("reserve-form").classList.remove("hidden");
  $("reserve-form").scrollIntoView({ behavior: "smooth", block: "start" });
}
function closeReserveForm() {
  editingReserveId = null;
  editingReserveTargetId = "";
  reserveFormTargetId = "";
  reserveFormTargetName = "";
  $("reserve-form").classList.add("hidden");
  $("reserve-error").textContent = "";
}
$("btn-reserve-new").addEventListener("click", () => openReserveForm(null));
$("btn-reserve-form-close").addEventListener("click", closeReserveForm);
function cancelReservation(id) {
  const target = [...serverReservations, ...supServerReservations].find((r) => r.id === id);
  if (!target || !canCancelReservation(target)) return;
  // 誤タップ防止: 一覧のキャンセルボタン・準備中の中断とも確認してから消す（両役割共通）。
  // みまもり側は全員表示でも取り違えないよう相手名も出す。
  const partnerName = isSupervisorRole()
    ? reservePartnerName(target.performerId) ||
      (editingReserveId === id ? reserveFormTargetName : "")
    : "";
  const who = partnerName ? `${partnerName}の予約\n` : "";
  if (!window.confirm(`この予約を削除しますか？\n${who}${fmtReserveDate(target.at)} ${fmtReserveTime(target.at)} ${reserveTaskName(target)}`)) return;
  // 予約はサーバー保存のみ。delete_reservation で消す（両役割共通）
  firedServerReserveIds.add(id); // 削除完了まで再取得で復活・再発火させない
  serverReservations = serverReservations.filter((x) => x.id !== id);
  supServerReservations = supServerReservations.filter((x) => x.id !== id);
  if (sb) {
    sb.rpc("delete_reservation", { p_id: id }).then(({ error }) => {
      if (error) throw error;
    }).catch((e) => {
      console.error("サーバー予約のキャンセルに失敗しました:", e);
      firedServerReserveIds.delete(id); // 消えていないので一覧に戻して再試行できるようにする
      showToast("予約を削除できませんでした");
      if (isSupervisorRole()) fetchSupReservations();
      else fetchServerReservations();
    });
  }
  if (editingReserveId === id) closeReserveForm();
  if (prepReserveId === id) endReservePrep();
  renderReserveList();
  showToast("予約を削除しました");
}
/* 編集中の旧予約がサーバーにまだあるか確認する。編集中に相手（または
   自分）がキャンセル／発火で消していたら、編集保存で復活させない。
   戻り値: true=ある / false=消えた / null=確認できなかった */
async function reservationStillExists(id) {
  if (!sb || !id) return null;
  try {
    const { data, error } = await sb.from("reservations")
      .select("id").eq("id", id).maybeSingle();
    if (error) throw error;
    return !!data;
  } catch (e) {
    console.error("編集中の予約の確認に失敗しました:", e);
    return null;
  }
}
/* 予約作成RPC。編集時は編集中の旧予約IDを除外指定して、サーバー側の
   重なりチェック（同時作成競合対策）で自分自身と重なって拒否されない
   ようにする。サーバー側SQLが未適用の間は除外指定を受け付けないので、
   その場合だけ旧形式（除外指定なし）で再試行する。 */
async function createReservationRpc(targetId, atIso, config, excludeId) {
  const args = { p_performer: targetId, p_at: atIso, p_config: config };
  if (!excludeId) return sb.rpc("create_reservation", args);
  const res = await sb.rpc("create_reservation", { ...args, p_exclude_id: excludeId });
  const msg = (res.error && res.error.message) || "";
  if (res.error && (res.error.code === "PGRST202" || /p_exclude_id|create_reservation/.test(msg))) {
    return sb.rpc("create_reservation", args);
  }
  return res;
}
$("btn-reserve-add").addEventListener("click", async () => {
  $("reserve-error").textContent = "";
  if (reserveTimeInvalid) {
    $("reserve-error").textContent = "開始時刻を正しく入力してください。";
    $("reserve-time-input").focus();
    return;
  }
  const at = new Date(reserveAtDate.getTime());
  if (!Number.isFinite(at.getTime())) {
    $("reserve-error").textContent = "開始時刻を選んでください。";
    return;
  }
  if (at.getTime() <= Date.now()) {
    $("reserve-error").textContent = "未来の時刻を選んでください。";
    return;
  }
  if (reserveAtTooSoon(at.getTime())) {
    $("reserve-error").textContent =
      "開始まで3分を切っているため保存できません。3分以上先の時刻を選んでください。";
    return;
  }
  const cycle = $("reserve-task-mode").value === "cycle";
  const minutes = cycle
    ? readMinutes("reserve-task-focus-minutes", "reserve-task-focus-custom")
    : readMinutes("reserve-task-minutes", "reserve-task-minutes-custom");
  const breakMin = readMinutes("reserve-task-break-minutes", "reserve-task-break-custom");
  const longBreakMin = readMinutes("reserve-task-longbreak", "reserve-task-longbreak-custom");
  if (!validMinutes(minutes) || !validMinutes(longBreakMin) || (cycle && !validMinutes(breakMin))) {
    $("reserve-error").textContent = "時間は1〜180分の数字で入力してください。";
    return;
  }
  if (charLen($("reserve-task-name").value.trim()) > 20) {
    $("reserve-error").textContent = "タスク名は20文字までです。";
    return;
  }
  const settings = captureReserveSettings();
  const candidate = reserveRange(at.getTime(), settings);
  const sup = isSupervisorRole();
  // サボらん側は自分宛て、みまもり側は選んだ相手宛てでサーバー保存する
  const targetId = sup
    ? (editingReserveId ? editingReserveTargetId : reserveFormTargetId || reserveTargetId)
    : (currentUser && currentUser.id);
  // 重なりチェック: 対象者のサーバー予約に対して行う（全員一覧表示でも他人分は除く）
  const existing = sup
    ? supServerReservations.filter((r) => r.performerId === targetId)
    : serverReservations;
  const overlapping = candidate && existing.find((r) => {
    if (r.id === editingReserveId) return false; // 編集中の自分自身とは重ならない
    const range = reserveRange(new Date(r.at).getTime(), r.settings);
    // 開始〜終了予定が重なるものは不可（ちょうど終了時刻に始まるのは可）
    return range && candidate.start < range.end && range.start < candidate.end;
  });
  if (overlapping) {
    $("reserve-error").textContent =
      `${fmtReserveAt(overlapping.at)}開始の予約と重なっています。別の時刻を選んでください。`;
    return;
  }
  const cancelable = !$("reserve-cancelable").classList.contains("on");
  const editingId = editingReserveId; // 保存中のフォーム開閉に影響されないよう固定
  if (!targetId) {
    $("reserve-error").textContent = sup
      ? "予約する相手を選んでください。"
      : "ログインしてください。";
    return;
  }
  $("btn-reserve-add").disabled = true;
  // 実行中タイマーとの重なりチェック（新規・編集とも。取得失敗時は省略）。
  // 実行中セッションとサイクル全体の記録（休憩・残りセット分）の遅い方で判定する
  const [runningSession, cycleEndMs] = await Promise.all([
    fetchRunningSession(targetId),
    fetchCycleStateEndMs(targetId),
  ]);
  const checkNow = Date.now();
  const conflictEnds = [
    reserveRunningConflictEndMs(at.getTime(), runningSession, checkNow),
    reserveEndConflictMs(at.getTime(), cycleEndMs, checkNow),
  ].filter((v) => v != null);
  const runningConflictEnd = conflictEnds.length ? Math.max(...conflictEnds) : null;
  if (runningConflictEnd != null) {
    $("reserve-error").textContent =
      `実行中のタイマーと重なっています（終了予定 ${fmtReserveTime(new Date(runningConflictEnd))}）。別の時刻を選んでください。`;
    $("btn-reserve-add").disabled = false;
    return;
  }
  // 編集保存の直前に旧予約がまだあるかサーバーで確認する（両役割）。
  // 編集中に消されていたら保存せず知らせてフォームを閉じる（復活防止）。
  if (editingId) {
    const stillExists = await reservationStillExists(editingId);
    if (editingReserveId !== editingId) { // 確認中にフォームが閉じられた
      $("btn-reserve-add").disabled = false;
      return;
    }
    if (stillExists === false) {
      closeReserveForm();
      if (sup) await fetchSupReservations();
      else await fetchServerReservations();
      showToast("この予約は消されました");
      $("btn-reserve-add").disabled = false;
      return;
    }
    if (stillExists === null) {
      $("reserve-error").textContent =
        "予約を確認できませんでした。通信を確認してもう一度保存してください。";
      $("btn-reserve-add").disabled = false;
      return;
    }
  }
  // 確認待ちの間に開始3分前を切っていたら、ここでも保存を止める
  if (reserveAtTooSoon(at.getTime())) {
    $("reserve-error").textContent = at.getTime() <= Date.now()
      ? "未来の時刻を選んでください。"
      : "開始まで3分を切っているため保存できません。3分以上先の時刻を選んでください。";
    $("btn-reserve-add").disabled = false;
    return;
  }
  try {
    // 編集は新規作成してから旧予約を消す（作成に失敗しても元の予約が残る）
    const { error } = await createReservationRpc(
      targetId, at.toISOString(), { ...settings, cancelable }, editingId
    );
    if (error) throw error;
    if (editingId) {
      const { error: delError } = await sb.rpc("delete_reservation", { p_id: editingId });
      if (delError) throw delError;
    }
    const wasEditing = !!editingId;
    closeReserveForm();
    if (sup) await fetchSupReservations();
    else await fetchServerReservations(); // 一覧更新＋発火判定（1分前以内なら準備画面へ）
    showToast(wasEditing ? "予約を更新しました" : "予約しました");
  } catch (e) {
    // サーバー側の重なりチェックで拒否された場合（同時作成など）は
    // 一覧を取り直した上で、分かりやすい文言で知らせる
    const msg = (e && e.message) || "";
    $("reserve-error").textContent = /reservation_overlap/.test(msg)
      ? "ほかの予約と重なっています。別の時刻を選んでください。"
      : /reservation_invalid_config/.test(msg)
        ? "予約の設定が正しくありません。時間を確認してください。"
        : `予約できませんでした: ${msg || e}`;
    if (sup) await fetchSupReservations();
    else await fetchServerReservations();
  } finally {
    $("btn-reserve-add").disabled = false;
  }
});
/* 予約準備・開始直後は、5秒開始カウントダウンと全く同じタイマー中画面を使う */
function setupReserveActiveScreen(r) {
  closeSettingsDrawer(true);
  currentTab = "timer";
  applyTab();
  applyTimerSettings(r.settings);
  const d = r.settings || {};
  const task = (d.task || "").trim() || "勉強";
  const minutes = d.mode === "cycle"
    ? reserveSettingMinutes(d, "focus", "focusCustom")
    : reserveSettingMinutes(d, "minutes", "minutesCustom");
  $("timer-idle").classList.add("hidden");
  $("timer-break").classList.add("hidden");
  $("timer-active").classList.remove("hidden");
  $("timer-end").textContent = "";
  $("timer-task").textContent = `${task} / 目標 ${minutes == null ? "?" : minutes}分`;
  $("cycle-info").textContent = "";
  $("timer-status").textContent = "スマホを置いてね";
  $("timer-error").textContent = "";
  $("btn-pause").classList.remove("hidden");
  $("btn-pause").disabled = true;
  $("btn-resume").classList.add("hidden");
  $("btn-finish").classList.remove("hidden");
  $("btn-finish").disabled = true;
  $("btn-finish").textContent = d.mode === "cycle" ? "1セット目終了" : "完了する";
  renderAutoAdvance(); // 自動で進むトグルは準備中も切り替えられる
}
function endReservePrep() {
  if (!prepReserveId && !window.__reservePrep) return;
  prepReserveId = null;
  window.__reservePrep = false;
  $("ring-prog").style.transition = "";
  $("btn-start").disabled = false;
  $("btn-pause").disabled = false;
  $("btn-abandon").classList.remove("hidden");
  $("btn-abandon").disabled = false;
  $("timer-active").classList.add("hidden");
  $("timer-idle").classList.remove("hidden");
  updateWorkingMode();
  updatePreview();
}
function showReservePrep(r, remainMs) {
  if (prepReserveId !== r.id) {
    prepReserveId = r.id;
    window.__reservePrep = true; // 名前変更・下メニュー無効、横画面で下メニュー非表示（カウントダウン中と同じ）
    setupReserveActiveScreen(r);
    // キャンセル可なら中断ボタンで予約キャンセル、不可なら出さない
    $("btn-abandon").classList.toggle("hidden", !r.cancelable);
    $("btn-abandon").disabled = false;
    $("btn-start").disabled = true;
    // リングは60秒に対する残り割合から、開始時刻ちょうどに0になるよう滑らかに減らす
    const ring = $("ring-prog");
    ring.style.transition = "none";
    ring.style.strokeDashoffset =
      String(CIRCUMFERENCE * Math.min(1, Math.max(0, remainMs / RESERVE_PREP_MS)));
    void ring.getBoundingClientRect();
    ring.style.transition = `stroke-dashoffset ${Math.max(0, remainMs)}ms linear`;
    ring.style.strokeDashoffset = "0";
    updateWorkingMode();
    window.scrollTo({ top: 0 });
  }
  $("timer-text").textContent = fmtClock(remainMs / 1000);
}
function deleteServerReservation(id) {
  firedServerReserveIds.add(id); // 削除に失敗しても再取得で復活・再発火させない
  serverReservations = serverReservations.filter((x) => x.id !== id);
  if (!sb) return;
  sb.rpc("delete_reservation", { p_id: id }).then(({ error }) => {
    if (error) console.error("サーバー予約の削除に失敗しました:", error);
  }, (e) => console.error("サーバー予約の削除に失敗しました:", e));
}
async function fireReservation(r, lateMs) {
  if (firingReserveId === r.id) return;
  firingReserveId = r.id;
  deleteServerReservation(r.id);
  prepReserveId = null;
  window.__reservePrep = true; // タイマー開始が確定するまで集中モードのまま、そのまま移る
  setupReserveActiveScreen(r);
  $("btn-abandon").classList.add("hidden");
  $("btn-start").disabled = true;
  $("timer-text").textContent = "00:00";
  const ring = $("ring-prog");
  ring.style.transition = "none";
  ring.style.strokeDashoffset = "0";
  renderReserveList();
  if (lateMs >= 30000) {
    const lateMin = Math.max(1, Math.ceil(lateMs / 60000));
    const note = $("reserve-late-note");
    note.textContent = `⏰ ${lateMin}分遅刻（離脱扱い）`;
    note.classList.remove("hidden");
    showToast(`${lateMin}分遅刻（離脱扱い）`);
  }
  updateWorkingMode();
  window.scrollTo({ top: 0 });
  try {
    await startSession();
  } finally {
    window.__reservePrep = false;
    $("ring-prog").style.transition = "";
    $("btn-start").disabled = false;
    $("btn-abandon").classList.remove("hidden");
    $("btn-abandon").disabled = false;
    if (!currentSession) {
      // 開始できなかったら設定画面へ戻す（エラー文はそちらに出る）
      $("reserve-late-note").classList.add("hidden");
      $("btn-pause").disabled = false;
      $("timer-active").classList.add("hidden");
      $("timer-idle").classList.remove("hidden");
      updatePreview();
    }
    updateWorkingMode();
    firingReserveId = null;
  }
  checkReservations();
}
function checkReservations() {
  if (!currentUser || !myProfile || myProfile.role !== "performer") {
    if (prepReserveId) endReservePrep();
    return;
  }
  // 作業中・休憩中・開始カウントダウン中は発火しない（終わってから判定）
  const cyc = loadCycle();
  if (currentSession || (cyc && cyc.phase === "break") || window.__countingDown || firingReserveId) return;
  let list = allReservations();
  const now = Date.now();
  const expired = list.filter((r) => now - new Date(r.at).getTime() > RESERVE_EXPIRE_MS);
  if (expired.length > 0) {
    for (const r of expired) deleteServerReservation(r.id);
    list = allReservations();
    renderReserveList();
    showToast("古い予約を消しました");
  }
  const next = list[0];
  if (!next) {
    if (prepReserveId) endReservePrep();
    return;
  }
  const diff = new Date(next.at).getTime() - now;
  if (diff <= 0) {
    fireReservation(next, -diff);
  } else if (diff <= RESERVE_PREP_MS) {
    showReservePrep(next, diff);
  } else if (prepReserveId) {
    endReservePrep();
  }
}
setInterval(checkReservations, 1000);
setInterval(fetchServerReservations, 30000); // サーバー予約を取り込む（移行の再試行も兼ねる）
// みまもり側は予約タブ表示中も30秒ごとに相手一覧ごと取り直す
// （相手の増減・名前変更・全員/特定の選択可否が開いたままでも反映される。
// loadSupervisor 内で予約一覧も取得する）。画面に戻った時も同じ。
setInterval(() => {
  if (document.hidden || currentTab !== "reserve" || !currentUser) return;
  if (isSupervisorRole()) loadSupervisor();
  else fetchSupReservations();
}, 30000);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) {
    checkReservations();
    fetchServerReservations();
    if (currentTab === "reserve" && currentUser) {
      if (isSupervisorRole()) loadSupervisor();
      else fetchSupReservations();
    }
  }
});

/* アプリ評価: 初回起動から7日目の起動時に1回だけ */
(function(){
  try{
    const key="mimamoru-first-launch";
    let first=localStorage.getItem(key);
    if(!first){localStorage.setItem(key,String(Date.now()));return;}
    if(localStorage.getItem("mimamoru-review-asked"))return;
    if(Date.now()-Number(first) < 7*24*60*60*1000)return;
    const cap=window.Capacitor;
    const review=cap && cap.Plugins && (cap.Plugins.CapgoInAppReview || cap.Plugins.InAppReview);
    if(!review)return; // プラグイン未搭載の版で「聞いたこと」にしない
    localStorage.setItem("mimamoru-review-asked","1");
    review.requestReview();
  }catch(e){}
})();
