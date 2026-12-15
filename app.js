"use strict";

/* FastSenKam: pelacak dan pengingat puasa sunnah Senin-Kamis.
   Akun lewat Supabase Auth, data di Postgres (Supabase) dengan salinan di localStorage. */

/* ---------- 1. alat kecil ---------- */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const DAY_NAMES = ["Minggu", "Senin", "Selasa", "Rabu", "Kamis", "Jumat", "Sabtu"];
const MONTHS = ["Januari", "Februari", "Maret", "April", "Mei", "Juni", "Juli", "Agustus", "September", "Oktober", "November", "Desember"];
const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des"];

const pad = (n) => String(n).padStart(2, "0");
const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const dateKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parseKey = (k) => { const [y, m, d] = k.split("-").map(Number); return new Date(y, m - 1, d); };
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const fmtDate = (d) => `${DAY_NAMES[d.getDay()]}, ${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
const fmtShort = (d) => `${DAY_NAMES[d.getDay()]}, ${d.getDate()} ${MONTHS_SHORT[d.getMonth()]}`;
const timeToDate = (base, hhmm) => {
  const [h, m] = hhmm.split(":").map(Number);
  return new Date(base.getFullYear(), base.getMonth(), base.getDate(), h, m, 0);
};

// Tanggal Hijriah (kalender Umm al-Qura bawaan peramban). Bisa berbeda satu hari
// dari penetapan pemerintah atau ormas di Indonesia.
let hijriFull = null, hijriParts = null;
try {
  hijriFull = new Intl.DateTimeFormat("id-u-ca-islamic-umalqura", { day: "numeric", month: "long", year: "numeric" });
  hijriParts = new Intl.DateTimeFormat("id-u-ca-islamic-umalqura", { month: "long", year: "numeric" });
} catch { /* peramban lama tanpa dukungan kalender ini */ }
const hijriText = (d) => (hijriFull ? hijriFull.format(d) : "");
const hijriDay = (d) => {
  if (!hijriFull) return "";
  const p = hijriFull.formatToParts(d).find((x) => x.type === "day");
  return p ? p.value : "";
};

// === Supabase Auth + Postgres, dengan localStorage sebagai cache ===
let storageMode = "local";
let authUser = null;        // pengguna Supabase yang sedang masuk
let currentUserUid = null;
let dbReady = false;
let storageWarned = false;
let cloudSaveWarningShown = false;
let cloudSaveQueue = Promise.resolve();
let sessionLoadUid = null;
let pendingAuthUsername = null;

window.initFastSenKam = async function () {
  try {
    if (!window.FSKDB) throw new Error("database.js belum dimuat.");
    await FSKDB.init();
    dbReady = true;
    storageMode = "supabase";

    FSKDB.onAuthChange(async (supaUser) => {
      authUser = supaUser;
      if (supaUser) {
        try {
          await restoreSession(supaUser);
        } catch (error) {
          console.error("Gagal memuat data akun:", error);
          sessionLoadUid = null;
          const message = error.code === "42501"
            ? "Login berhasil, tetapi data akun tidak bisa dibuka. Coba lagi nanti."
            : "Login berhasil, tetapi data akun gagal dimuat. Periksa koneksi lalu muat ulang.";
          $("#auth-error").textContent = message;
        }
      } else {
        showSignedOutState();
      }
    });
  } catch (error) {
    console.error("Supabase gagal diinisialisasi:", error);
    dbReady = false;
    storageMode = "local";
    $("#auth-error").textContent = "Layanan akun belum tersambung. Periksa koneksi internet lalu muat ulang.";
  }
};

// Salinan lokal menjaga UI tetap sinkron; Supabase jadi sumber utama.
const store = {
  get(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch { return fallback; }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch {
      if (!storageWarned) {
        storageWarned = true;
        toast("Data tidak tersimpan", "Penyimpanan peramban penuh atau diblokir. Periksa ruang penyimpanan perangkat.");
      }
      return false;
    }
  }
};

const svgIcon = (id) => {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "ic");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#${id}`);
  svg.appendChild(use);
  return svg;
};
const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

/* ---------- state ---------- */
let user = null;            // nama pengguna yang sedang masuk
let data = null;            // data puasa milik pengguna
let authMode = "login";
let currentView = "journal";
let selectedKey = null;     // tanggal yang rinciannya sedang dibuka
let calMonth = null;        // tanggal 1 pada bulan yang tampil di kalender
let tickTimer = null;
let timesSeq = 0;
const timesCache = {};
let draftDates = new Set(); // tanggal terpilih di form pengaturan (mode custom)
let pickerWeeks = 12;
let targetTouched = false;
let wizardOn = false;       // true saat pengguna baru diarahkan langkah demi langkah
let wizStep = 1;

const PREF_DEFAULT = { evening: true, sahur: true, imsak: true, iftar: true, target: true, sahurMin: 30 };
const SAHUR_CHOICES = [15, 30, 45, 60];
const prefs = () => ({ ...PREF_DEFAULT, ...((data && data.prefs) || {}) });
// Data dari versi lama belum punya catatan dan preferensi.
function normalizeData() {
  if (!data) return;
  if (!data.notes || typeof data.notes !== "object") data.notes = {};
  if (!data.prefs || typeof data.prefs !== "object") data.prefs = { ...PREF_DEFAULT };
  if (!data.fired) data.fired = {};
}
const dataKeyOf = (key) => `fsk:data:${key}`;
function saveData() {
  if (!user || !data) return false;
  const localSaved = store.set(dataKeyOf(currentUserUid || user), data);

  // Simpan snapshot secara berurutan agar perubahan terakhir tidak tertimpa request lama.
  if (currentUserUid && dbReady) {
    const uid = currentUserUid;
    const username = user;
    const snapshot = JSON.parse(JSON.stringify(data));
    cloudSaveQueue = cloudSaveQueue
      .then(() => FSKDB.saveUserData(uid, username, snapshot))
      .catch((error) => {
        console.error("Sinkronisasi ke Supabase gagal:", error);
        if (!cloudSaveWarningShown) {
          cloudSaveWarningShown = true;
          toast("Sinkronisasi tertunda", "Perubahan tersimpan di perangkat ini, tetapi belum terkirim ke server. Periksa koneksi internet.");
        }
      });
  }
  return localSaved;
}
const todayStart = () => startOfDay(new Date());

/* ---------- 2. notifikasi dan toast ---------- */
function toast(title, body) {
  const box = el("div", "toast");
  box.append(el("strong", "", title), el("span", "", body || ""));
  $("#toast-area").appendChild(box);
  setTimeout(() => box.remove(), 8000);
}

function showModal(title, text) {
  $("#modal-title").textContent = title;
  $("#modal-text").textContent = text;
  $("#modal").classList.remove("hidden");
  $("#modal-close").focus();
}

function notify(title, body) {
  toast(title, body);
  if ("Notification" in window && Notification.permission === "granted") {
    try { new Notification(title, { body }); } catch { /* sebagian peramban ponsel memblokir */ }
  }
}

function updateNotifButton() {
  const supported = "Notification" in window;
  const perm = supported ? Notification.permission : "unsupported";
  $("#btn-notif").classList.toggle("hidden", perm !== "default");
  // Peramban hanya mengizinkan notifikasi sistem di https atau localhost. Beri tahu pengguna
  // supaya tidak bingung kenapa tombol aktifkan tidak ada.
  let text = "";
  if (!supported || !window.isSecureContext) {
    text = "Notifikasi sistem tidak tersedia di alamat ini (butuh https atau localhost). Pengingat tetap muncul di dalam halaman selama halaman terbuka.";
  } else if (perm === "denied") {
    text = "Notifikasi diblokir di peramban ini. Aktifkan lewat pengaturan situs. Sementara itu pengingat muncul di dalam halaman.";
  }
  const note = $("#notif-note");
  note.textContent = text;
  note.classList.toggle("hidden", !text);
}

/* ---------- 3. autentikasi Supabase dan pemulihan data ---------- */
function setAuthMode(mode) {
  authMode = mode;
  $$(".seg-tab").forEach((tab) => tab.classList.toggle("is-on", tab.dataset.auth === mode));
  $("#auth-submit").textContent = mode === "login" ? "Masuk" : "Daftar";
  $("#auth-pass").autocomplete = mode === "login" ? "current-password" : "new-password";
  $("#auth-user-field").classList.toggle("hidden", mode !== "register");
  $("#auth-user").required = mode === "register";
  $("#auth-error").textContent = "";
}

function authErrorMessage(error) {
  const messages = {
    user_already_exists: "Email ini sudah terdaftar. Coba masuk.",
    email_exists: "Email ini sudah terdaftar. Coba masuk.",
    validation_failed: "Format email tidak valid.",
    email_address_invalid: "Format email tidak valid.",
    invalid_credentials: "Email atau kata sandi salah.",
    email_not_confirmed: "Email belum dikonfirmasi. Buka tautan di email pendaftaran.",
    weak_password: "Kata sandi terlalu lemah. Gunakan minimal 6 karakter.",
    over_request_rate_limit: "Terlalu banyak percobaan. Coba lagi beberapa saat nanti.",
    over_email_send_rate_limit: "Email konfirmasi terlalu sering dikirim. Coba lagi beberapa saat nanti.",
    signup_disabled: "Pendaftaran sedang ditutup.",
    network: "Koneksi internet bermasalah. Coba lagi."
  };
  return messages[error.code] || "Terjadi kesalahan. Coba lagi.";
}

async function handleAuth(event) {
  event.preventDefault();
  const email = $("#auth-email").value.trim().toLowerCase();
  const pass = $("#auth-pass").value;
  const name = $("#auth-user").value.trim().toLowerCase();
  const err = $("#auth-error");
  const submit = $("#auth-submit");
  err.textContent = "";

  if (!dbReady) {
    err.textContent = "Layanan akun belum siap. Muat ulang halaman.";
    return;
  }
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    err.textContent = "Masukkan alamat email yang valid.";
    return;
  }
  if (pass.length < 6) {
    err.textContent = "Kata sandi minimal 6 karakter.";
    return;
  }
  if (authMode === "register" && !/^[a-z0-9_.-]{3,30}$/.test(name)) {
    err.textContent = "Nama pengguna 3 sampai 30 karakter: huruf kecil, angka, titik, garis bawah, atau strip.";
    return;
  }

  submit.disabled = true;
  submit.textContent = "Memproses…";
  try {
    if (authMode === "register") {
      pendingAuthUsername = name;
      const res = await FSKDB.signUp(email, pass, name);
      if (res.alreadyRegistered) {
        pendingAuthUsername = null;
        err.textContent = "Email ini sudah terdaftar. Coba masuk.";
        return;
      }
      if (res.needsConfirm) {
        pendingAuthUsername = null;
        $("#auth-form").reset();
        setAuthMode("login");
        toast("Cek email kamu", `Tautan konfirmasi sudah dikirim ke ${email}. Buka tautannya, lalu masuk.`);
        return;
      }
      // onAuthChange memuat data setelah Supabase membuat sesi.
    } else {
      await FSKDB.signIn(email, pass);
      // onAuthChange menangani pemulihan sesi.
    }
    $("#auth-form").reset();
  } catch (error) {
    pendingAuthUsername = null;
    err.textContent = authErrorMessage(error);
  } finally {
    submit.disabled = false;
    submit.textContent = authMode === "login" ? "Masuk" : "Daftar";
  }
}

async function restoreSession(supaUser) {
  const uid = supaUser.id;
  if (sessionLoadUid === uid && currentUserUid === uid && user) return;
  sessionLoadUid = uid;
  currentUserUid = uid;

  const legacySession = store.get("fsk:session", null);
  const legacyName = typeof legacySession === "string" ? legacySession : "";
  const fallbackName = (supaUser.email || "pengguna").split("@")[0].toLowerCase().replace(/[^a-z0-9_.-]/g, "").slice(0, 30) || "pengguna";
  const cloudRecord = await FSKDB.getUserData(uid);
  const metaName = supaUser.user_metadata && typeof supaUser.user_metadata.username === "string" ? supaUser.user_metadata.username : "";
  const name = pendingAuthUsername || (cloudRecord && cloudRecord.username) || metaName || fallbackName;
  pendingAuthUsername = null;
  let loadedData = cloudRecord && cloudRecord.data && typeof cloudRecord.data === "object"
    ? cloudRecord.data
    : null;

  // Migrasi satu kali dan hanya setelah persetujuan. Password/hash akun lokal tidak pernah dipindahkan.
  if (!loadedData) {
    const candidateNames = [...new Set([legacyName, name].filter(Boolean))];
    let legacyOwner = "";
    let legacyData = null;
    for (const candidate of candidateNames) {
      const found = store.get(dataKeyOf(candidate), null);
      if (found && typeof found === "object") {
        legacyOwner = candidate;
        legacyData = found;
        break;
      }
    }
    if (legacyData) {
      const approved = window.confirm(
        `Ditemukan jurnal lama milik akun lokal "${legacyOwner}" pada perangkat ini. Pindahkan jurnal dan pengaturannya ke akun cloud "${name}"? Kata sandi lama tidak ikut dipindahkan. Data lokal tidak dihapus.`
      );
      if (approved) {
        loadedData = legacyData;
        await FSKDB.saveUserData(uid, name, loadedData);
      }
    }
  }

  // Jaga agar pemuatan lama tidak menimpa sesi yang sudah berganti.
  if (!authUser || authUser.id !== uid) return;
  user = name;
  data = loadedData;
  if (data) normalizeData();
  if (data) store.set(dataKeyOf(uid), data);
  store.set("fsk:session", null); // sesi berikutnya selalu dipulihkan dari Supabase Auth
  showAuthenticatedApp(name);
}

function showAuthenticatedApp(name) {
  $("#who-name").textContent = name;
  $("#view-auth").classList.add("hidden");
  $("#app").classList.remove("hidden");
  calMonth = new Date(todayStart().getFullYear(), todayStart().getMonth(), 1);
  if (!data) {
    openSettings(true);
  } else {
    pickDefaultSelection();
    showView("journal");
  }
  startTicker();
}

function showSignedOutState() {
  user = null;
  data = null;
  currentUserUid = null;
  sessionLoadUid = null;
  selectedKey = null;
  clearInterval(tickTimer);
  closeDetail();
  $("#app").classList.add("hidden");
  $("#view-auth").classList.remove("hidden");
  setAuthMode("login");
}

async function logout() {
  if (!dbReady) {
    showSignedOutState();
    return;
  }
  try {
    // Pastikan perubahan terakhir sudah diserahkan ke Supabase sebelum sesi ditutup.
    await cloudSaveQueue.catch(() => {});
    await FSKDB.signOut();
  } catch (error) {
    console.error("Gagal keluar:", error);
    toast("Gagal keluar", "Periksa koneksi lalu coba lagi.");
  }
}

/* ---------- navigasi ---------- */
function showView(name) {
  currentView = name;
  $$(".view").forEach((v) => v.classList.add("hidden"));
  $(`#view-${name}`).classList.remove("hidden");
  $$("[data-view]").forEach((b) => b.classList.toggle("is-on", b.dataset.view === name));
  $("#app").classList.toggle("no-detail", !(name === "journal" || name === "calendar"));
  closeDetail();
  renderAll();
  window.scrollTo(0, 0);
}

const isNarrow = () => window.matchMedia("(max-width: 1179px)").matches;
function openDetail() {
  $("#detail").classList.add("is-open");
  $("#scrim").classList.remove("hidden");
  $("#detail-close").focus();
}
function closeDetail() {
  $("#detail").classList.remove("is-open");
  $("#scrim").classList.add("hidden");
}

/* ---------- 4. pengaturan ---------- */
// Pola hari di form: both (Senin dan Kamis), mon, thu, atau custom (pilih tanggal sendiri).
const patternDays = { both: [1, 4], mon: [1], thu: [4] };
function currentPattern() {
  const r = $("input[name=pattern]:checked");
  return r ? r.value : "both";
}
function currentMode() { return currentPattern() === "custom" ? "custom" : "weekly"; }
function patternOf(dt) {
  if (!dt) return "both";
  if (dt.mode === "custom") return "custom";
  const k = dt.days.slice().sort().join();
  return k === "1" ? "mon" : k === "4" ? "thu" : "both";
}

function openSettings(firstTime) {
  wizardOn = Boolean(firstTime);
  wizStep = 1;
  $$("input[name=pattern]").forEach((r) => (r.checked = r.value === patternOf(data)));
  draftDates = new Set((data && data.dates) || []);
  pickerWeeks = 12;
  targetTouched = Boolean(data);
  $("#set-target").value = data ? data.target : 12;
  $("#set-city").value = data ? data.city : "";
  $("#set-country").value = data ? data.country : "Indonesia";
  applyMode();
  renderWizard();
  showView("settings");
}

// Pengguna baru: satu langkah per layar. Pengguna lama: semua bagian dalam satu halaman.
function renderWizard() {
  $("#settings-form").classList.toggle("is-wizard", wizardOn);
  $$(".step").forEach((s) => s.classList.toggle("is-cur", !wizardOn || Number(s.dataset.step) === wizStep));
  $("#settings-title").textContent = wizardOn ? "Atur puasa" : "Akun";
  $("#settings-sub").textContent = wizardOn ? `Langkah ${wizStep} dari 3` : "Profil, tampilan, dan pengaturan puasa";
  $("#account-top").classList.toggle("hidden", wizardOn);
  $("#btn-back").classList.toggle("hidden", !wizardOn || wizStep === 1);
  $("#btn-next").classList.toggle("hidden", !wizardOn || wizStep === 3);
  $("#btn-save").classList.toggle("hidden", wizardOn && wizStep < 3);
  $("#btn-save").textContent = wizardOn ? "Simpan dan mulai" : "Simpan";
  $("#settings-error").textContent = "";
  $("#settings-extra").classList.toggle("hidden", wizardOn);
  if (!wizardOn) { renderExtra(); renderAccount(); }
}

function validateStep(n) {
  const err = $("#settings-error");
  if (n === 1 && currentPattern() === "custom" && draftDates.size === 0) { err.textContent = "Pilih minimal satu tanggal."; return false; }
  if (n === 2) {
    const t = parseInt($("#set-target").value, 10);
    if (!Number.isInteger(t) || t < 1 || t > 500) { err.textContent = "Target harus antara 1 dan 500."; return false; }
  }
  return true;
}

function goStep(delta) {
  if (delta > 0 && !validateStep(wizStep)) return;
  wizStep = Math.min(3, Math.max(1, wizStep + delta));
  renderWizard();
  window.scrollTo(0, 0);
}

// Daftar Senin/Kamis dari hari ini sampai pickerWeeks minggu ke depan,
// digabung dengan tanggal yang sudah dipilih (termasuk yang sudah lewat).
function candidateDates() {
  const today = todayStart();
  const end = addDays(today, pickerWeeks * 7);
  const keys = new Set(draftDates);
  for (let d = today; d <= end; d = addDays(d, 1)) {
    if (d.getDay() === 1 || d.getDay() === 4) keys.add(dateKey(d));
  }
  return Array.from(keys).sort();
}

function applyMode() {
  $("#mode-custom").classList.toggle("hidden", currentMode() !== "custom");
  $$(".option").forEach((o) => o.classList.toggle("is-on", o.querySelector("input").checked));
  if (currentMode() === "custom") renderPicker();
  updatePeriod();
}

function renderPicker() {
  const box = $("#date-picker");
  box.replaceChildren();
  let lastMonth = "";
  let grid = null;
  for (const key of candidateDates()) {
    const d = parseKey(key);
    const month = `${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
    if (month !== lastMonth) {
      lastMonth = month;
      grid = el("div", "date-grid");
      box.append(el("div", "date-month", month), grid);
    }
    const label = el("label", "date-chip" + (draftDates.has(key) ? " selected" : ""));
    const cb = el("input");
    cb.type = "checkbox";
    cb.value = key;
    cb.checked = draftDates.has(key);
    label.append(cb, el("span", "", `${DAY_NAMES[d.getDay()]} ${d.getDate()}`));
    grid.appendChild(label);
  }
  updateCustomCount();
}

function updateCustomCount() {
  if (currentMode() === "custom") {
    const n = draftDates.size;
    const input = $("#set-target");
    if (!targetTouched && n > 0) input.value = n;
    const target = parseInt(input.value, 10);
    let text = `Dipilih: ${n} tanggal.`;
    if (Number.isInteger(target) && target > n) text += ` Masih kurang ${target - n} tanggal untuk mencapai target.`;
    $("#custom-count").textContent = text;
  }
  updatePeriod();
}

// Menjelaskan periode target: berapa pekan dan kapan paling cepat selesai.
function draftFastDay(d) {
  const p = currentPattern();
  return p === "custom" ? draftDates.has(dateKey(d)) : patternDays[p].includes(d.getDay());
}

function updatePeriod() {
  const note = $("#period-note");
  const target = parseInt($("#set-target").value, 10);
  if (!Number.isInteger(target) || target < 1) { note.textContent = ""; return; }
  const today = todayStart();
  let count = 0;
  let end = null;
  for (let i = 0; i < 3650 && !end; i++) {
    const d = addDays(today, i);
    if (draftFastDay(d)) { count++; if (count === target) end = d; }
  }
  if (!end) {
    note.textContent = currentPattern() === "custom" ? `Tanggal yang dipilih belum cukup untuk ${target} hari. Tambah tanggal di langkah sebelumnya.` : "";
    return;
  }
  const days = Math.round((end - today) / 86400000) + 1;
  note.textContent = `Sekitar ${Math.ceil(days / 7)} pekan. Selesai paling cepat ${fmtDate(end)} jika semua hari terpenuhi. Hari batal atau uzur memperpanjang waktunya.`;
}

function handleSettings(e) {
  e.preventDefault();
  if (wizardOn && wizStep < 3) { goStep(1); return; } // Enter di langkah 1 atau 2 berarti lanjut
  const pattern = currentPattern();
  const mode = currentMode();
  const target = parseInt($("#set-target").value, 10);
  const city = $("#set-city").value.trim();
  const country = $("#set-country").value.trim();
  const fail = (step, msg) => {
    if (wizardOn) { wizStep = step; renderWizard(); }
    $("#settings-error").textContent = msg;
  };
  let days = data ? data.days : [1, 4];
  let dates = data && data.dates ? data.dates : [];

  if (mode === "weekly") {
    days = patternDays[pattern];
  } else {
    dates = Array.from(draftDates).sort();
    if (dates.length === 0) return fail(1, "Pilih minimal satu tanggal.");
  }
  if (!Number.isInteger(target) || target < 1 || target > 500) return fail(2, "Target harus antara 1 dan 500.");
  if (!city || !country) return fail(3, "Isi kota dan negara untuk jadwal waktu.");

  const base = { mode, days, dates, target, city, country };
  if (!data) { data = { ...base, startDate: dateKey(new Date()), log: {}, notes: {}, prefs: { ...PREF_DEFAULT }, fired: {}, targetNotified: false }; }
  else Object.assign(data, base);
  normalizeData();
  if (doneCount() < target) data.targetNotified = false;
  saveData();
  wizardOn = false;
  pickDefaultSelection();
  tick();
  showView("journal");
}

/* ---------- 5. aturan puasa ---------- */
// Hari yang diharamkan puasa menurut mazhab Syafi'i (rujukan: NU Online, "5 Hari yang Diharamkan
// Berpuasa"): 1 Syawal, 10 Dzulhijjah, dan 11-13 Dzulhijjah. Tanggal dihitung dari kalender Hijriah
// bawaan peramban (Umm al-Qura) yang bisa berbeda sehari dari penetapan resmi, jadi hasilnya
// hanya "perkiraan" dan hari di sekitarnya ikut diberi catatan "perlu dicek".
let hijriNum = null;
try { hijriNum = new Intl.DateTimeFormat("en-u-ca-islamic-umalqura", { day: "numeric", month: "numeric" }); } catch { /* tanpa kalender Hijriah */ }
const forbiddenCache = {};
function forbiddenOf(d) {
  if (!hijriNum) return null;
  const k = dateKey(d);
  if (k in forbiddenCache) return forbiddenCache[k];
  const parts = hijriNum.formatToParts(d);
  const m = Number((parts.find((x) => x.type === "month") || {}).value);
  const day = Number((parts.find((x) => x.type === "day") || {}).value);
  let r = null;
  if (m === 10 && day === 1) r = "1 Syawal (Idul Fitri)";
  else if (m === 12 && day === 10) r = "10 Dzulhijjah (Idul Adha)";
  else if (m === 12 && day >= 11 && day <= 13) r = `${day} Dzulhijjah (hari Tasyrik)`;
  forbiddenCache[k] = r;
  return r;
}
function warnOf(d) {
  const own = forbiddenOf(d);
  if (own) {
    return { level: "own", text: `Perkiraan: ${own}. Menurut mazhab Syafi'i (rujukan NU Online), berpuasa pada hari ini diharamkan. Tanggal hari raya mengikuti penetapan resmi dan bisa berbeda sehari dari kalender perangkat, jadi periksa dulu. Pengingat tidak dikirim untuk hari ini.` };
  }
  for (const n of [-1, 1]) {
    const x = addDays(d, n);
    const r = forbiddenOf(x);
    if (r) return { level: "near", text: `Dekat ${r} pada ${fmtShort(x)}. Tanggal hari raya bisa berbeda sehari dari kalender perangkat. Periksa penetapan resmi sebelum berpuasa.` };
  }
  return null;
}

// Status harian di data.log: "done" (progres +1), "broken" (batal, progres tetap),
// "excused" (uzur, progres tetap dan rutinitas tidak putus). Tidak ada catatan = belum diisi.
const isFastDay = (d) =>
  data.mode === "custom" ? data.dates.includes(dateKey(d)) : data.days.includes(d.getDay());
const countOf = (status) => Object.values(data.log).filter((v) => v === status).length;
const doneCount = () => countOf("done");
const targetReached = () => doneCount() >= data.target;

// Hari puasa sampai hari ini (terbaru dulu): jadwal ditambah tanggal yang sudah pernah dicatat.
function pastFastDates(today, limit) {
  const todayKey = dateKey(today);
  const keys = new Set(Object.keys(data.log));
  if (data.mode === "custom") {
    data.dates.forEach((k) => keys.add(k));
  } else {
    for (let d = parseKey(data.startDate); d <= today; d = addDays(d, 1)) {
      if (isFastDay(d)) keys.add(dateKey(d));
    }
  }
  return Array.from(keys).filter((k) => k <= todayKey).sort().reverse().slice(0, limit).map(parseKey);
}

// Hari puasa dari hari ini ke depan (terdekat dulu).
function upcomingFastDates(today, limit) {
  const out = [];
  for (let i = 0; i < 400 && out.length < limit; i++) {
    const d = addDays(today, i);
    if (isFastDay(d)) out.push(d);
  }
  return out;
}

function stateOf(key, todayKey) {
  if (data.log[key]) return data.log[key];
  return key > todayKey ? "future" : "todo";
}

function setStatus(status) {
  if (!data || !selectedKey) return;
  if (selectedKey > dateKey(todayStart())) return; // hari yang belum tiba tidak bisa dicatat
  if (status === "reset") delete data.log[selectedKey];
  else data.log[selectedKey] = status;
  saveData();
  renderAll();
  checkTarget();
}

function checkTarget() {
  if (targetReached() && !data.targetNotified) {
    data.targetNotified = true;
    saveData();
    const msg = `Kamu telah menyelesaikan ${data.target} hari puasa sunnah. Semoga Allah menerima dan menguatkan istiqomahmu.`;
    showModal("Target tercapai", msg);
    if (prefs().target) notify("Target puasa tercapai", msg);
  }
}

function pickDefaultSelection() {
  const today = todayStart();
  const next = upcomingFastDates(today, 1)[0];
  const past = pastFastDates(today, 1)[0];
  selectedKey = dateKey(next || past || today);
}

/* ---------- 6. jadwal waktu dan pengingat ---------- */
// Selisih UTC sebuah zona waktu, misalnya "GMT+7". Dipakai membandingkan kota dan perangkat.
function offsetLabel(tz) {
  try {
    const part = new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "shortOffset" }).formatToParts(new Date()).find((p) => p.type === "timeZoneName");
    return part ? part.value : "";
  } catch { return ""; }
}
const deviceOffset = () => offsetLabel(Intl.DateTimeFormat().resolvedOptions().timeZone);
// Waktu dari API memakai jam di kota. Jam perangkat dipakai untuk memicu pengingat, jadi
// keduanya harus sama. Jika API tidak menyebut zona waktu, tidak bisa diperiksa dan dianggap cocok.
const tzMismatch = (t) => Boolean(t.tz) && offsetLabel(t.tz) !== deviceOffset();
const tzMessage = (t) =>
  `Waktu di atas mengikuti zona waktu kota (${offsetLabel(t.tz)}), sedangkan perangkatmu ${deviceOffset()}. Pengingat berbasis waktu tidak dikirim agar tidak meleset.`;

const TIMES_SOURCE_TEXT = "Aladhan (aladhan.com), metode Kemenag Indonesia (metode 20)";
const timesKey = (d) => `${dateKey(d)}|${data.city}|${data.country}`;
const staleKey = () => `fsk:lasttimes:${user}`;
const fmtStamp = (ms) => {
  const d = new Date(ms);
  return `${d.getDate()} ${MONTHS_SHORT[d.getMonth()]}, ${pad(d.getHours())}.${pad(d.getMinutes())}`;
};

// Jadwal terakhir yang berhasil dimuat untuk kota yang sama. Hanya untuk ditampilkan
// sebagai data lama, tidak pernah dipakai untuk pengingat.
function readStale() {
  const s = store.get(staleKey(), null);
  return s && s.city === data.city && s.country === data.country ? s : null;
}

// Hasil: { status: "ok", imsak, fajr, maghrib, fetchedAt } atau { status: "error", stale, retryAt }.
// Tidak ada jadwal cadangan: kalau gagal, jadwal dinyatakan tidak tersedia.
async function loadTimes(day, force) {
  const key = timesKey(day);
  const hit = timesCache[key];
  if (!force && hit && (hit.status === "ok" || Date.now() < hit.retryAt)) return hit;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    const dd = `${pad(day.getDate())}-${pad(day.getMonth() + 1)}-${day.getFullYear()}`;
    const url = `https://api.aladhan.com/v1/timingsByCity/${dd}?city=${encodeURIComponent(data.city)}&country=${encodeURIComponent(data.country)}&method=20`;
    const res = await fetch(url, { signal: ctrl.signal }).finally(() => clearTimeout(timer));
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()).data;
    const t = body.timings;
    if (!t || !t.Imsak || !t.Fajr || !t.Maghrib) throw new Error("data tidak lengkap");
    const meta = body.meta;
    const out = { status: "ok", imsak: t.Imsak.slice(0, 5), fajr: t.Fajr.slice(0, 5), maghrib: t.Maghrib.slice(0, 5), tz: (meta && meta.timezone) || "", fetchedAt: Date.now() };
    timesCache[key] = out;
    store.set(staleKey(), { city: data.city, country: data.country, for: dateKey(day), imsak: out.imsak, fajr: out.fajr, maghrib: out.maghrib, fetchedAt: out.fetchedAt });
    return out;
  } catch {
    const out = { status: "error", stale: readStale(), retryAt: Date.now() + 60000 }; // coba otomatis lagi setelah 1 menit
    timesCache[key] = out;
    return out;
  }
}

// Jadwal hari ini, dipakai pengingat. Menampilkan peringatan di Jurnal jika gagal.
async function checkTodayTimes(force) {
  const t = await loadTimes(todayStart(), force);
  const bad = t.status !== "ok" || tzMismatch(t);
  $("#times-alert-text").textContent = t.status !== "ok"
    ? "Jadwal waktu hari ini tidak tersedia, jadi pengingat sahur, imsak, dan berbuka tidak dikirim."
    : bad ? tzMessage(t) : "";
  $("#times-alert").classList.toggle("hidden", !bad);
  return t;
}

function setTimeValues(v) {
  $("#t-imsak").textContent = v ? v.imsak : "--:--";
  $("#t-subuh").textContent = v ? v.fajr : "--:--";
  $("#t-maghrib").textContent = v ? v.maghrib : "--:--";
}

function showTimesLoading() {
  setTimeValues(null);
  $("#times-list").classList.remove("is-stale");
  const box = $("#times-state");
  box.className = "times-state is-loading";
  box.replaceChildren(el("p", "", "Memuat jadwal waktu..."));
  $("#times-source").textContent = `Sumber: ${TIMES_SOURCE_TEXT}.`;
}

function showTimes(t, d) {
  const box = $("#times-state");
  const ok = t.status === "ok";
  setTimeValues(ok ? t : t.stale);
  $("#times-list").classList.toggle("is-stale", !ok && Boolean(t.stale));
  if (ok) {
    const mismatch = tzMismatch(t);
    box.className = mismatch ? "times-state" : "times-state hidden";
    box.replaceChildren(...(mismatch ? [el("p", "", tzMessage(t))] : []));
    $("#times-source").textContent = `Sumber: ${TIMES_SOURCE_TEXT}. Dimuat ${fmtStamp(t.fetchedAt)}.`;
    if (dateKey(d) === dateKey(todayStart()) && !mismatch) $("#times-alert").classList.add("hidden"); // jadwal hari ini sudah pulih
    return;
  }
  box.className = "times-state";
  const msg = el("p");
  msg.append(el("strong", "", "Jadwal waktu tidak tersedia. "), "Pengingat sahur, imsak, dan berbuka tidak dikirim sampai jadwal berhasil dimuat.");
  box.replaceChildren(msg);
  if (t.stale) {
    box.appendChild(el("p", "", `Angka di atas adalah data lama: jadwal untuk ${fmtShort(parseKey(t.stale.for))}, dimuat ${fmtStamp(t.stale.fetchedAt)}. Jangan dijadikan acuan untuk hari ini.`));
  }
  const retry = el("button", "btn btn-small", "Coba muat ulang");
  retry.type = "button";
  retry.addEventListener("click", () => {
    const seq = ++timesSeq;
    showTimesLoading();
    loadTimes(d, true).then((r) => { if (seq === timesSeq) showTimes(r, d); });
  });
  box.appendChild(retry);
  $("#times-source").textContent = `Sumber yang dicoba: ${TIMES_SOURCE_TEXT}.`;
}

function renderTimes(d) {
  const seq = ++timesSeq;
  const hit = timesCache[timesKey(d)];
  if (hit && (hit.status === "ok" || Date.now() < hit.retryAt)) { showTimes(hit, d); return; }
  showTimesLoading();
  loadTimes(d).then((t) => { if (seq === timesSeq) showTimes(t, d); });
}

function fireOnce(key, title, body) {
  if (data.fired[key]) return;
  data.fired[key] = true;
  saveData();
  notify(title, body);
}

function fireWithin(key, when, now, title, body) {
  const diff = now - when;
  if (diff >= 0 && diff < 10 * 60000) fireOnce(key, title, body);
}

function pruneFired(today) {
  const limit = addDays(today, -14);
  for (const k of Object.keys(data.fired)) {
    const m = k.match(/\d{4}-\d{2}-\d{2}/);
    if (!m || parseKey(m[0]) < limit) delete data.fired[k];
  }
}

async function tick() {
  if (!user || !data) return;
  const now = new Date();
  const today = startOfDay(now);
  const tomorrow = addDays(today, 1);
  const todayKey = dateKey(today);

  pruneFired(today);
  if (targetReached()) return;

  const p = prefs();
  if (p.evening && isFastDay(tomorrow) && !forbiddenOf(tomorrow) && now.getHours() >= 20) {
    fireOnce(`remind:${dateKey(tomorrow)}`, `Besok puasa ${DAY_NAMES[tomorrow.getDay()]}`, "Jangan lupa niat dan makan sahur.");
  }

  const needTimes = isFastDay(today) && !forbiddenOf(today) && !data.log[todayKey] && (p.sahur || p.imsak || p.iftar);
  if (!needTimes) $("#times-alert").classList.add("hidden");
  if (needTimes) {
    const t = await checkTodayTimes(false);
    if (t.status !== "ok" || tzMismatch(t)) return; // tanpa jadwal yang valid, tidak ada pengingat berbasis waktu
    const imsak = timeToDate(today, t.imsak);
    const sahur = new Date(imsak.getTime() - p.sahurMin * 60000);
    const iftar = timeToDate(today, t.maghrib);
    if (p.sahur) fireWithin(`sahur:${todayKey}`, sahur, now, "Waktunya sahur", `Imsak pukul ${t.imsak}.`);
    if (p.imsak) fireWithin(`imsak:${todayKey}`, imsak, now, "Waktu imsak", "Hentikan makan dan minum, lalu niatkan puasa.");
    if (p.iftar) fireWithin(`iftar:${todayKey}`, iftar, now, "Waktu berbuka", "Selamat berbuka. Jangan lupa catat puasamu hari ini.");
  }
}

function startTicker() {
  clearInterval(tickTimer);
  tick();
  tickTimer = setInterval(tick, 30000);
}

/* ---------- 7. tampilan ---------- */
const STATE_LABEL = { done: "Selesai", broken: "Batal", excused: "Uzur", todo: "Belum dicatat", future: "Terjadwal" };
const STATE_ICON = { done: "i-check", broken: "i-x", excused: "i-minus" };
const HINTS = {
  done: "Dihitung ke progres.",
  broken: "Tidak menambah progres. Soal perlu atau tidaknya qadha, para ulama berbeda pendapat. Lihat Info sunnah.",
  excused: "Tidak menambah progres, tetapi rutinitasmu tidak dianggap putus. Alasannya catatan pribadimu, aplikasi tidak menilainya.",
  todo: "Belum ada catatan. Kalau lupa mencatat, kamu masih bisa mencatatnya sekarang.",
  future: "Hari puasanya belum tiba. Status bisa dicatat mulai hari itu.",
};

function markEl(state, mini) {
  const m = el("span", `mark s-${state === "future" ? "todo" : state}${mini ? " mini" : ""}`);
  if (STATE_ICON[state]) m.appendChild(svgIcon(STATE_ICON[state]));
  return m;
}

function renderAll() {
  if (!data) return;
  if (currentView === "journal") renderJournal();
  if (currentView === "calendar") renderCalendar();
  renderSelection();
  renderDetail();
  updateNotifButton();
}

// Hari puasa yang sudah lewat (bukan hari ini) dan belum dicatat, terbaru dulu.
function unloggedKeys() {
  const today = todayStart();
  const todayKey = dateKey(today);
  return pastFastDates(today, 400).map(dateKey).filter((k) => k < todayKey && !data.log[k]);
}

function saveNote() {
  if (!data || !selectedKey || selectedKey > dateKey(todayStart())) return;
  const v = $("#d-note").value.slice(0, 500);
  if (v.trim()) data.notes[selectedKey] = v; else delete data.notes[selectedKey];
  $("#d-note-count").textContent = v.length;
  saveData();
}

/* --- Info sunnah: ringkasan dari artikel NU Online --- */
const NU_NOTE = "Ringkasan dari artikel, belum ditinjau langsung oleh ulama atau lembaga.";
const INFO = [
  {
    title: "Dasar puasa Senin dan Kamis",
    intro: "Puasa Senin dan Kamis adalah puasa sunnah. Hadits yang disebut dalam artikel:",
    points: [
      "Aisyah menyebut Nabi ﷺ selalu menjaga puasa Senin dan Kamis (HR. Tirmidzi dan Ahmad).",
      "Amal disampaikan pada hari Senin dan Kamis, dan Nabi ﷺ ingin amalnya disampaikan ketika beliau sedang berpuasa (HR. Tirmidzi).",
      "Pintu surga dibuka pada hari Senin dan Kamis (HR. Muslim).",
      "Ketika ditanya tentang puasa Senin, Nabi ﷺ menjawab bahwa pada hari itu beliau dilahirkan dan wahyu turun kepadanya (HR. Muslim).",
    ],
    sources: [{
      title: "Tata Cara Puasa Senin-Kamis: Niat, Waktu, dan Keutamaannya",
      url: "https://islam.nu.or.id/puasa/tata-cara-puasa-senin-kamis-niat-waktu-dan-keutamaannya-Z4hw0",
      by: "Muhamad Abror, NU Online, 20 Juli 2021",
      refs: "Wahbah az-Zuhaili, Fiqhul Islami wa Adillatuh, juz 3, h. 1641; Al-Bujairami, Hasyiyah al-Bujairami 'alal Khatib, juz 2, h. 116",
    }],
  },
  {
    title: "Niat",
    points: [
      "Niat sebaiknya dilakukan pada malam hari, sejak terbenam matahari sampai terbit fajar.",
      "Jika lupa berniat pada malam hari, boleh berniat pada siang hari, dari pagi sampai sebelum zuhur, selama belum melakukan hal yang membatalkan puasa.",
    ],
    lafal: [
      ["Niat malam, Senin", "Nawaitu shauma yaumil itsnaini lillâhi ta‘âlâ."],
      ["Niat malam, Kamis", "Nawaitu shauma yaumil khamîsi lillâhi ta‘âlâ."],
      ["Niat siang, Senin", "Nawaitu shauma hâdzal yaumi ‘an adâ’i sunnati yaumil itsnaini lillâhi ta‘âlâ."],
      ["Niat siang, Kamis", "Nawaitu shauma hâdzal yaumi ‘an adâ’i sunnati yaumil khamîsi lillâhi ta‘âlâ."],
    ],
    sources: [{
      title: "Tata Cara Puasa Senin-Kamis: Niat, Waktu, dan Keutamaannya",
      url: "https://islam.nu.or.id/puasa/tata-cara-puasa-senin-kamis-niat-waktu-dan-keutamaannya-Z4hw0",
      by: "Muhamad Abror, NU Online, 20 Juli 2021",
      refs: "Wahbah az-Zuhaili, Fiqhul Islami wa Adillatuh, juz 3, h. 1641; Al-Bujairami, Hasyiyah al-Bujairami 'alal Khatib, juz 2, h. 116",
    }],
  },
  {
    title: "Waktu puasa, sahur, dan imsak",
    points: [
      "Puasa berlangsung dari terbit fajar sampai terbenam matahari.",
      "Akhir waktu sahur adalah terbit fajar, yaitu masuknya waktu puasa. Akhir sahur tidak sama dengan imsak.",
      "Imsak adalah perkiraan waktu berhati-hati sebelum waktu puasa. Dalam praktiknya sekitar 10 menit sebelum masuk Subuh. Artikel mengaitkannya dengan jarak sekitar 50 ayat dalam hadits riwayat Bukhari.",
    ],
    appNote: "Waktu Imsak, Subuh, dan Maghrib di aplikasi diambil dari API jadwal salat. Cara API menghitung Imsak belum kami verifikasi, jadi periksa jadwal resmi atau jadwal masjid setempat.",
    sources: [
      {
        title: "Akhir Waktu Sahur dan Imsak Apakah Sama?",
        url: "https://islam.nu.or.id/ramadhan/akhir-waktu-sahur-dan-imsak-apakah-sama-O3E7M",
        by: "Muhammad Afifuddin, NU Online, 15 Maret 2024",
        refs: "Al-Mawardi, Al-Hawil Kabir, jilid III, h. 404",
      },
      {
        title: "Tata Cara Puasa Senin-Kamis: Niat, Waktu, dan Keutamaannya",
        url: "https://islam.nu.or.id/puasa/tata-cara-puasa-senin-kamis-niat-waktu-dan-keutamaannya-Z4hw0",
        by: "Muhamad Abror, NU Online, 20 Juli 2021",
        refs: "",
      },
    ],
  },
  {
    title: "Jika puasa sunnah dibatalkan",
    intro: "Artikel membahas puasa sunnah secara umum, dengan puasa Syawal sebagai contoh.",
    points: [
      "Jika puasa sunnah dibatalkan karena uzur, para ulama sepakat tidak ada kewajiban qadha.",
      "Jika dibatalkan tanpa uzur, ulama berbeda pendapat. Imam Malik dan Abu Hanifah mewajibkan qadha. Imam Syafi'i dan sejumlah ulama tidak mewajibkannya.",
      "Dalam pandangan Imam Syafi'i, qadha tidak wajib tetapi dianjurkan, dan membatalkan puasa sunnah tanpa uzur hukumnya makruh.",
    ],
    appNote: "Di aplikasi, Batal dan Uzur adalah catatan pribadimu dan tidak menambah progres. Aplikasi tidak menilai alasanmu. Aturan progres ini keputusan desain aplikasi, bukan hukum agama.",
    sources: [{
      title: "Hukum Batalkan Puasa Sunah dan Konsekuensinya",
      url: "https://nu.or.id/bahtsul-masail/hukum-batalkan-puasa-sunah-dan-konsekuensinya-0LBSF",
      by: "Alhafiz Kurniawan, NU Online, terbit pertama 18 Juni 2018",
      refs: "Ibnu Rusyd, Bidayatul Mujtahid wa Nihayatul Muqtashid, h. 287; Abu Bakar Al-Hishni, Kifayatul Akhyar, juz I, h. 174",
    }],
  },
  {
    title: "Hari yang diharamkan berpuasa",
    intro: "Menurut mazhab Syafi'i seperti dijelaskan artikel, puasa diharamkan pada hari berikut:",
    points: [
      "1 Syawal (Idul Fitri) dan 10 Dzulhijjah (Idul Adha). Artikel menyebut dasarnya ijma' ulama dan hadits riwayat Bukhari dan Muslim.",
      "11, 12, dan 13 Dzulhijjah (hari Tasyrik). Artikel menyebut hadits riwayat Abu Dawud dan Muslim bahwa hari-hari itu adalah hari makan, minum, dan berdzikir.",
    ],
    appNote: "Aplikasi menandai hari puasa yang jatuh pada atau dekat tanggal-tanggal ini berdasarkan kalender Hijriah perangkat, yang bisa berbeda sehari dari penetapan pemerintah atau ormas. Pada hari yang tepat ditandai, aplikasi tidak mengirim pengingat. Hari yang dimakruhkan seperti yaumus syak tidak ditandai. Periksa penetapan resmi sebelum berpuasa.",
    sources: [{
      title: "5 Hari yang Diharamkan Berpuasa",
      url: "https://islam.nu.or.id/syariah/5-hari-yang-diharamkan-berpuasa-mV3KO",
      by: "Alwi Jamalulel Ubab, NU Online, 17 Maret 2024",
      refs: "Al-Khatib As-Syirbini, Al-Iqna' fi Halli Alfadzi Abi Syuja', juz I, h. 239",
    }],
  },
];

function renderInfo() {
  const box = $("#info-body");
  box.replaceChildren();
  for (const s of INFO) {
    const sec = el("section", "info-sec");
    sec.appendChild(el("h2", "", s.title));
    if (s.intro) sec.appendChild(el("p", "", s.intro));
    if (s.points) { const ul = el("ul"); s.points.forEach((t) => ul.appendChild(el("li", "", t))); sec.appendChild(ul); }
    if (s.lafal) {
      const ul = el("ul", "lafal");
      s.lafal.forEach(([label, text]) => { const li = el("li"); li.append(el("b", "", label), text); ul.appendChild(li); });
      sec.appendChild(ul);
    }
    if (s.appNote) sec.appendChild(el("p", "app-note", s.appNote));
    const src = el("div", "src");
    src.appendChild(el("strong", "", "Sumber"));
    for (const r of s.sources) {
      const p = el("p");
      if (/^https:\/\//.test(r.url)) {
        const a = el("a", "", r.title);
        a.href = r.url; a.target = "_blank"; a.rel = "noopener noreferrer";
        p.appendChild(a);
      } else p.appendChild(document.createTextNode(r.title));
      p.appendChild(document.createTextNode(`. ${r.by}.${r.refs ? ` Rujukan kitab: ${r.refs}.` : ""}`));
      src.appendChild(p);
    }
    src.appendChild(el("p", "", NU_NOTE));
    sec.appendChild(src);
    box.appendChild(sec);
  }
}

/* --- Jurnal --- */
function rowEl(d, todayKey) {
  const key = dateKey(d);
  const state = stateOf(key, todayKey);
  const li = el("li");
  const btn = el("button", "row" + (key === selectedKey ? " is-sel" : ""));
  btn.type = "button";
  btn.dataset.key = key;
  const main = el("span", "row-main");
  main.append(el("span", "row-date", fmtShort(d)), el("span", "row-sub", hijriText(d) + (data.notes[key] ? " \u00b7 ada catatan" : "") + (warnOf(d) ? " \u00b7 perlu dicek" : "")));
  const label = key === todayKey && state === "todo" ? "Hari ini" : STATE_LABEL[state];
  btn.append(markEl(state), main, el("span", "row-state", label));
  li.appendChild(btn);
  return li;
}

function renderJournal() {
  const today = todayStart();
  const todayKey = dateKey(today);

  $("#j-date").textContent = fmtDate(today);
  const hj = hijriText(today);
  $("#j-hijri").textContent = hj;
  $(".dot-sep").hidden = !hj;

  const done = doneCount();
  $("#f-done").textContent = done;
  $("#f-target").textContent = data.target;
  $("#f-bar").style.width = `${Math.min(100, Math.round((done / data.target) * 100))}%`;
  $("#f-pct").textContent = `${Math.min(100, Math.round((done / data.target) * 100))}% dari target`;
  $("#f-broken").textContent = countOf("broken");
  $("#f-excused").textContent = countOf("excused");

  const next = upcomingFastDates(today, 3).find((d) => !(dateKey(d) === todayKey && data.log[todayKey]));
  if (next) {
    const diff = Math.round((next - today) / 86400000);
    $("#f-next").textContent = diff === 0 ? "Hari ini" : diff === 1 ? "Besok" : `${diff} hari lagi`;
    $("#f-next-sub").textContent = fmtShort(next);
  } else {
    $("#f-next").textContent = "-";
    $("#f-next-sub").textContent = "Belum ada jadwal";
  }

  const missing = unloggedKeys();
  $("#unlogged-note").classList.toggle("hidden", missing.length === 0);
  if (missing.length) {
    $("#unlogged-text").textContent = `${missing.length} hari puasa yang sudah lewat belum dicatat. Yang terbaru: ${fmtShort(parseKey(missing[0]))}.`;
  }

  const up = $("#list-upcoming");
  up.replaceChildren(...upcomingFastDates(today, 6).map((d) => rowEl(d, todayKey)));
  const past = $("#list-past");
  past.replaceChildren(...pastFastDates(today, 13).filter((d) => dateKey(d) !== todayKey).slice(0, 12).map((d) => rowEl(d, todayKey)));
}

/* --- Kalender --- */
function renderCalendar() {
  const y = calMonth.getFullYear();
  const m = calMonth.getMonth();
  const today = todayStart();
  const todayKey = dateKey(today);
  const first = new Date(y, m, 1);
  const last = new Date(y, m + 1, 0);

  $("#c-title").textContent = `${MONTHS[m]} ${y}`;
  if (hijriParts) {
    const a = hijriParts.format(first);
    const b = hijriParts.format(last);
    $("#c-hijri").textContent = a === b ? a : `${a} sampai ${b}`;
  }

  const grid = $("#cal-grid");
  grid.replaceChildren();
  const offset = (first.getDay() + 6) % 7; // pekan dimulai Senin
  for (let i = 0; i < offset; i++) grid.appendChild(el("div", "cal-cell"));

  let scheduled = 0;
  const tally = { done: 0, broken: 0, excused: 0 };
  for (let day = 1; day <= last.getDate(); day++) {
    const d = new Date(y, m, day);
    const key = dateKey(d);
    const fast = isFastDay(d);
    const isToday = key === todayKey;

    if (!fast) {
      const cell = el("div", "cal-cell" + (isToday ? " is-today" : ""));
      cell.appendChild(el("div", "cal-top")).appendChild(el("span", "cal-num", String(day)));
      grid.appendChild(cell);
      continue;
    }

    scheduled++;
    const state = stateOf(key, todayKey);
    if (tally[state] !== undefined) tally[state]++;
    const warn = warnOf(d);
    const cell = el("button", "cal-cell is-fast" + (isToday ? " is-today" : "") + (key === selectedKey ? " is-sel" : "") + (warn ? " is-warn" : ""));
    cell.type = "button";
    cell.dataset.key = key;
    cell.setAttribute("aria-label", `${fmtDate(d)}, ${STATE_LABEL[state]}${warn ? ", perlu dicek: pada atau dekat hari yang diharamkan puasa" : ""}`);
    const top = el("div", "cal-top");
    top.append(el("span", "cal-num", String(day)), el("span", "cal-hj", hijriDay(d)));
    cell.append(top, markEl(state, true));
    grid.appendChild(cell);
  }

  $("#c-summary").textContent = scheduled
    ? `Bulan ini: ${tally.done} selesai, ${tally.broken} batal, ${tally.excused} uzur dari ${scheduled} hari terjadwal. Angka kecil di tiap hari adalah tanggal Hijriah.`
    : "Tidak ada hari puasa terjadwal bulan ini.";
}

/* --- seleksi dan rincian hari --- */
function renderSelection() {
  $$(".row, .cal-cell.is-fast").forEach((n) => n.classList.toggle("is-sel", n.dataset.key === selectedKey));
}

function selectKey(key, open) {
  selectedKey = key;
  renderSelection();
  renderDetail();
  if (open && isNarrow()) openDetail();
}

function renderDetail() {
  if (!data || !selectedKey) return;
  const d = parseKey(selectedKey);
  const todayKey = dateKey(todayStart());
  const state = stateOf(selectedKey, todayKey);
  const future = selectedKey > todayKey;

  $("#d-title").textContent = fmtDate(d);
  $("#d-hijri").textContent = hijriText(d);
  $("#d-city").textContent = data.city;
  $$("#d-status button").forEach((b) => {
    const on = b.dataset.status === "reset" ? state === "todo" || state === "future" : b.dataset.status === state;
    b.setAttribute("aria-checked", String(on));
    b.disabled = future;
  });
  $("#d-hint").textContent = HINTS[state];
  const warn = warnOf(d);
  $("#d-warn").textContent = warn ? warn.text : "";
  $("#d-warn").classList.toggle("hidden", !warn);

  const note = $("#d-note");
  note.value = data.notes[selectedKey] || "";
  note.disabled = future;
  $("#d-note-count").textContent = note.value.length;

  renderTimes(d);
}

/* ---------- 8. pengingat, ekspor, cadangan, hapus data ---------- */
function renderExtra() {
  const p = prefs();
  $$("#prefs-list input[data-pref]").forEach((cb) => (cb.checked = Boolean(p[cb.dataset.pref])));
  $("#p-sahur-min").value = String(p.sahurMin);
  $("#prefs-status").textContent = "";
  $("#data-status").textContent = "";
}

// Hari puasa beruntun: selesai menambah, uzur tidak memutus, batal atau terlewat memutus.
function streakCount() {
  const today = todayStart();
  const todayKey = dateKey(today);
  let n = 0;
  for (const d of pastFastDates(today, 400)) {
    const k = dateKey(d);
    const s = data.log[k];
    if (s === "done") n++;
    else if (s === "excused" || k === todayKey) continue;
    else break;
  }
  return n;
}

function renderAccount() {
  const mail = authUser && authUser.email;
  $("#acc-avatar").textContent = (user || "?").charAt(0).toUpperCase();
  $("#acc-name").textContent = user || "";
  $("#acc-email").textContent = mail || "";
  $("#acc-done").textContent = doneCount();
  $("#acc-streak").textContent = streakCount();
  $("#acc-target").textContent = data ? data.target : 0;
  applyTheme();
}

function savePrefs() {
  const next = { ...prefs() };
  $$("#prefs-list input[data-pref]").forEach((cb) => (next[cb.dataset.pref] = cb.checked));
  const m = parseInt($("#p-sahur-min").value, 10);
  next.sahurMin = SAHUR_CHOICES.includes(m) ? m : PREF_DEFAULT.sahurMin;
  data.prefs = next;
  $("#prefs-status").textContent = saveData() ? "Tersimpan." : "Gagal menyimpan.";
}

function downloadText(filename, mime, text) {
  const url = URL.createObjectURL(new Blob([text], { type: mime }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// Sel CSV: tanda kutip digandakan, dan awalan = + - @ diberi apostrof agar tidak dibaca
// sebagai rumus oleh aplikasi spreadsheet.
function csvCell(v) {
  let s = String(v === undefined || v === null ? "" : v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return `"${s.replace(/"/g, '""')}"`;
}

function exportCsv() {
  const today = todayStart();
  const keys = new Set([...Object.keys(data.log), ...Object.keys(data.notes)]);
  pastFastDates(today, 5000).forEach((d) => keys.add(dateKey(d)));
  const rows = [["Tanggal", "Hari", "Hijriah (perkiraan)", "Status", "Catatan"]];
  Array.from(keys).sort().forEach((k) => {
    const d = parseKey(k);
    rows.push([k, DAY_NAMES[d.getDay()], hijriText(d), STATE_LABEL[stateOf(k, dateKey(today))], data.notes[k] || ""]);
  });
  const text = "﻿" + rows.map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
  downloadText(`fastsenkam-jurnal-${dateKey(today)}.csv`, "text/csv;charset=utf-8", text);
  $("#data-status").textContent = `Jurnal diunduh (${rows.length - 1} baris).`;
}

function exportJson() {
  // Nama pengguna dan kata sandi sengaja tidak ikut. Hanya data puasa.
  const payload = { app: "FastSenKam", version: 1, exportedAt: new Date().toISOString(), data };
  downloadText(`fastsenkam-cadangan-${dateKey(todayStart())}.json`, "application/json", JSON.stringify(payload, null, 2));
  $("#data-status").textContent = "Cadangan diunduh. Simpan di tempat yang aman, isinya catatan ibadahmu.";
}

const KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
const validKey = (k) => typeof k === "string" && KEY_RE.test(k) && dateKey(parseKey(k)) === k;

// Memeriksa dan membersihkan isi cadangan. Tidak ada yang dipercaya apa adanya.
function sanitizeBackup(src) {
  const bad = (m) => { throw new Error(m); };
  if (!src || typeof src !== "object" || src.app !== "FastSenKam" || !src.data || typeof src.data !== "object") bad("Ini bukan file cadangan FastSenKam.");
  if (src.version !== 1) bad("Versi cadangan tidak dikenali.");
  const o = src.data;
  const mode = o.mode === "custom" ? "custom" : o.mode === "weekly" ? "weekly" : bad("Jenis jadwal pada cadangan tidak valid.");
  const days = Array.isArray(o.days) ? Array.from(new Set(o.days)).filter((n) => n === 1 || n === 4).sort() : [];
  const dates = Array.isArray(o.dates) ? Array.from(new Set(o.dates.filter(validKey))).sort().slice(0, 200) : [];
  if (mode === "weekly" && days.length === 0) bad("Hari puasa pada cadangan tidak valid.");
  if (mode === "custom" && dates.length === 0) bad("Tanggal puasa pada cadangan tidak valid.");
  const target = o.target;
  if (!Number.isInteger(target) || target < 1 || target > 500) bad("Target pada cadangan tidak valid.");
  const str = (v) => (typeof v === "string" ? v.trim().slice(0, 60) : "");
  const city = str(o.city), country = str(o.country);
  if (!city || !country) bad("Kota atau negara pada cadangan kosong.");
  if (!validKey(o.startDate)) bad("Tanggal mulai pada cadangan tidak valid.");

  const log = {}, notes = {};
  const today = dateKey(todayStart());
  let skipped = 0;
  for (const [k, v] of Object.entries(o.log && typeof o.log === "object" ? o.log : {})) {
    if (validKey(k) && k <= today && (v === "done" || v === "broken" || v === "excused")) log[k] = v; else skipped++;
  }
  for (const [k, v] of Object.entries(o.notes && typeof o.notes === "object" ? o.notes : {})) {
    if (validKey(k) && k <= today && typeof v === "string" && v.trim()) notes[k] = v.slice(0, 500); else skipped++;
  }
  const p = o.prefs && typeof o.prefs === "object" ? o.prefs : {};
  const clean = { ...PREF_DEFAULT };
  for (const k of ["evening", "sahur", "imsak", "iftar", "target"]) if (typeof p[k] === "boolean") clean[k] = p[k];
  if (SAHUR_CHOICES.includes(p.sahurMin)) clean.sahurMin = p.sahurMin;

  const out = { mode, days: mode === "weekly" ? days : [], dates: mode === "custom" ? dates : [], target, city, country, startDate: o.startDate, log, notes, prefs: clean, fired: {}, targetNotified: false };
  out.targetNotified = Object.values(log).filter((v) => v === "done").length >= target;
  return { out, skipped };
}

function importBackup(file) {
  const status = $("#data-status");
  if (!file) return;
  if (file.size > 1024 * 1024) { status.textContent = "File terlalu besar untuk cadangan FastSenKam."; return; }
  const reader = new FileReader();
  reader.onerror = () => { status.textContent = "File tidak bisa dibaca."; };
  reader.onload = () => {
    let result;
    try { result = sanitizeBackup(JSON.parse(String(reader.result))); }
    catch (err) { status.textContent = err instanceof SyntaxError ? "File bukan JSON yang valid." : err.message; return; }
    if (!window.confirm(`Ganti seluruh data puasa di akun ini dengan isi cadangan (${Object.keys(result.out.log).length} catatan status)? Data saat ini akan hilang.`)) return;
    data = result.out;
    if (!saveData()) return;
    pickDefaultSelection();
    tick();
    showView("journal");
    toast("Cadangan dipulihkan", result.skipped ? `${result.skipped} isian yang tidak valid dilewati.` : "Semua isian berhasil dipulihkan.");
  };
  reader.readAsText(file);
}

async function deleteAccount() {
  if (!window.confirm(`Hapus akun "${user}" dan seluruh jurnalnya? Tindakan ini tidak bisa dibatalkan.`)) return;
  const email = authUser && authUser.email;
  const uid = currentUserUid;
  const name = user;
  try {
    await cloudSaveQueue.catch(() => {});
    if (email) {
      const password = window.prompt("Masukkan kata sandi untuk konfirmasi:");
      if (password === null) return;
      await FSKDB.reauth(email, password);
    }
    await FSKDB.deleteAccount();
    localStorage.removeItem(dataKeyOf(uid || name));
    localStorage.removeItem(dataKeyOf(name));
    localStorage.removeItem(`fsk:lasttimes:${name}`);
    localStorage.removeItem("fsk:session");
    toast("Akun dihapus", "Akunmu dan seluruh datanya sudah dihapus.");
  } catch (error) {
    console.error("Penghapusan akun gagal:", error);
    const why = error.code === "invalid_credentials" ? "Kata sandi salah."
      : error.code === "network" ? "Periksa koneksi lalu coba lagi."
      : "Akun belum bisa dihapus. Coba lagi nanti.";
    toast("Akun belum terhapus", why);
  }
}

/* ---------- 9. event dan mulai ---------- */
function bindEvents() {
  renderInfo();
  $("#auth-form").addEventListener("submit", handleAuth);
  $$(".seg-tab").forEach((t) => t.addEventListener("click", () => setAuthMode(t.dataset.auth)));
  $("#btn-logout").addEventListener("click", logout);
  $("#btn-logout-m").addEventListener("click", logout);
  $("#btn-logout-a").addEventListener("click", logout);
  $("#account-top").addEventListener("click", (e) => {
    const b = e.target.closest("[data-theme-pref]");
    if (b) setTheme(b.dataset.themePref);
  });
  darkQuery.addEventListener("change", applyTheme);
  applyTheme();
  $("#modal-close").addEventListener("click", () => $("#modal").classList.add("hidden"));

  $$("[data-view]").forEach((b) =>
    b.addEventListener("click", () => {
      if (b.dataset.view === "settings") openSettings(false);
      else showView(b.dataset.view);
    })
  );

  $("#btn-notif").addEventListener("click", async () => {
    if (!("Notification" in window)) return;
    await Notification.requestPermission();
    updateNotifButton();
    if (Notification.permission === "granted") toast("Notifikasi aktif", "Pengingat muncul selama halaman ini terbuka.");
  });

  // pilih hari dari daftar atau kalender
  $("#view-journal").addEventListener("click", (e) => {
    const row = e.target.closest("button.row");
    if (row) selectKey(row.dataset.key, true);
  });
  $("#cal-grid").addEventListener("click", (e) => {
    const cell = e.target.closest("button.cal-cell");
    if (cell) selectKey(cell.dataset.key, true);
  });
  $("#d-status").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-status]");
    if (b && !b.disabled) setStatus(b.dataset.status);
  });
  $("#d-note").addEventListener("input", saveNote);
  $("#btn-unlogged").addEventListener("click", () => {
    const k = unloggedKeys()[0];
    if (k) selectKey(k, true);
  });
  $("#prefs-list").addEventListener("change", savePrefs);
  $("#p-sahur-min").addEventListener("change", savePrefs);
  $("#btn-export-csv").addEventListener("click", exportCsv);
  $("#btn-export-json").addEventListener("click", exportJson);
  $("#btn-import").addEventListener("click", () => $("#file-import").click());
  $("#file-import").addEventListener("change", (e) => { importBackup(e.target.files[0]); e.target.value = ""; });
  $("#btn-delete").addEventListener("click", deleteAccount);
  $("#detail-close").addEventListener("click", closeDetail);
  $("#scrim").addEventListener("click", closeDetail);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { closeDetail(); $("#modal").classList.add("hidden"); }
  });

  // navigasi bulan
  const goMonth = (delta) => { calMonth = new Date(calMonth.getFullYear(), calMonth.getMonth() + delta, 1); renderCalendar(); renderSelection(); };
  $("#c-prev").addEventListener("click", () => goMonth(-1));
  $("#c-next").addEventListener("click", () => goMonth(1));
  $("#c-today").addEventListener("click", () => {
    const t = todayStart();
    calMonth = new Date(t.getFullYear(), t.getMonth(), 1);
    if (isFastDay(t)) selectedKey = dateKey(t);
    renderAll();
  });

  // pengaturan
  $("#settings-form").addEventListener("submit", handleSettings);
  $$("input[name=pattern]").forEach((r) => r.addEventListener("change", applyMode));
  $("#btn-next").addEventListener("click", () => goStep(1));
  $("#btn-back").addEventListener("click", () => goStep(-1));
  $("#btn-alert-retry").addEventListener("click", () => checkTodayTimes(true).then(() => renderDetail()));
  $("#set-target").addEventListener("input", () => { targetTouched = true; updateCustomCount(); });
  $("#date-picker").addEventListener("change", (e) => {
    const cb = e.target;
    if (!cb.matches("input[type=checkbox]")) return;
    if (cb.checked) draftDates.add(cb.value); else draftDates.delete(cb.value);
    cb.closest(".date-chip").classList.toggle("selected", cb.checked);
    updateCustomCount();
  });
  $("#mode-custom .quick").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-quick]");
    if (!b) return;
    const box = $("#date-picker");
    const top = box.scrollTop;
    if (b.dataset.quick === "clear") draftDates.clear();
    else candidateDates().forEach((k) => { if (parseKey(k).getDay() === Number(b.dataset.quick)) draftDates.add(k); });
    renderPicker();
    box.scrollTop = top;
  });
  $("#btn-more-dates").addEventListener("click", () => {
    const box = $("#date-picker");
    const top = box.scrollTop;
    pickerWeeks += 4;
    renderPicker();
    box.scrollTop = top;
  });
}

/* ---------- 10. tema ---------- */
const THEME_KEY = "fsk:theme";
const darkQuery = window.matchMedia("(prefers-color-scheme: dark)");
const themePref = () => { try { return localStorage.getItem(THEME_KEY) || "system"; } catch { return "system"; } };

function applyTheme() {
  const pref = themePref();
  const dark = pref === "dark" || (pref === "system" && darkQuery.matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  const meta = $('meta[name="theme-color"]');
  if (meta) meta.content = dark ? "#161c18" : "#f2f3f0";
  $$("[data-theme-pref]").forEach((b) => {
    const on = b.dataset.themePref === pref;
    b.classList.toggle("is-on", on);
    b.setAttribute("aria-checked", String(on));
  });
}

function setTheme(pref) {
  try { localStorage.setItem(THEME_KEY, pref); } catch { /* tema tetap berlaku untuk sesi ini */ }
  applyTheme();
}

function init() {
  bindEvents();
  setAuthMode("login");
  window.initFastSenKam();
}

init();
