// FastSenKam: lapisan data Supabase (Auth + Postgres).
// Dimuat sebagai script biasa (bukan module) setelah supabase-js. Semua yang dipakai app.js
// lewat satu objek: window.FSKDB.
//
// Nilai Supabase dibaca dari env.js (window.__ENV), yang dibuat oleh build.js dari environment variable
// SUPABASE_URL dan SUPABASE_KEY. Pakai publishable/anon key, bukan service_role atau secret key.
// Keamanan data dijaga Row Level Security di supabase/schema.sql, bukan oleh kerahasiaan key.

(function () {
  "use strict";

  const ENV = window.__ENV || {};
  const SUPABASE_URL = String(ENV.SUPABASE_URL || "");
  const SUPABASE_KEY = String(ENV.SUPABASE_KEY || "");

  let client = null;

  function configured() {
    return /^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(SUPABASE_URL) && SUPABASE_KEY.length > 0;
  }

  // Ubah error Supabase menjadi Error biasa dengan .code yang stabil untuk app.js.
  function fail(error, fallbackCode) {
    const e = new Error((error && error.message) || "Terjadi kesalahan");
    const msg = String((error && error.message) || "").toLowerCase();
    e.code = (error && error.code) || fallbackCode || "unknown";
    e.status = error && error.status;
    if (!error || !error.code) {
      if (/failed to fetch|network|load failed/.test(msg)) e.code = "network";
      else if (/invalid login credentials/.test(msg)) e.code = "invalid_credentials";
      else if (/already registered/.test(msg)) e.code = "user_already_exists";
    }
    return e;
  }

  async function init() {
    if (client) return client;
    if (typeof supabase === "undefined" || !supabase.createClient) {
      throw new Error("supabase-js belum dimuat. Periksa script di index.html.");
    }
    if (!configured()) {
      throw new Error("env.js belum ada atau SUPABASE_URL dan SUPABASE_KEY kosong. Jalankan node build.js.");
    }
    client = supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
    });
    return client;
  }

  // callback(user | null). Dipanggil untuk sesi awal, login, logout.
  // Pemanggilan Supabase di dalam callback bawaan bisa macet, jadi ditunda satu putaran.
  function onAuthChange(callback) {
    client.auth.onAuthStateChange((event, session) => {
      const user = session && session.user ? session.user : null;
      setTimeout(() => callback(user, event), 0);
    });
  }

  async function signUp(email, password, username) {
    const { data, error } = await client.auth.signUp({
      email, password, options: { data: { username } }
    });
    if (error) throw fail(error);
    // Jika konfirmasi email aktif dan email sudah terdaftar, Supabase tidak memberi error,
    // tetapi daftar identitas kosong.
    if (data.user && Array.isArray(data.user.identities) && data.user.identities.length === 0) {
      return { alreadyRegistered: true };
    }
    // Tanpa sesi berarti pengguna harus mengonfirmasi email dulu.
    return { needsConfirm: !data.session };
  }

  async function signIn(email, password) {
    const { error } = await client.auth.signInWithPassword({ email, password });
    if (error) throw fail(error);
  }

  async function signOut() {
    const { error } = await client.auth.signOut();
    if (error) throw fail(error);
  }

  // Dipakai untuk memastikan kata sandi benar sebelum akun dihapus.
  async function reauth(email, password) {
    const { error } = await client.auth.signInWithPassword({ email, password });
    if (error) throw fail(error);
  }

  async function getUserData(uid) {
    const { data, error } = await client
      .from("user_data")
      .select("username, data, updated_at")
      .eq("user_id", uid)
      .maybeSingle();
    if (error) throw fail(error);
    return data; // null bila pengguna belum punya data
  }

  async function saveUserData(uid, username, payload) {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new TypeError("Data FastSenKam harus berupa objek.");
    }
    const { error } = await client.from("user_data").upsert(
      { user_id: uid, username: String(username || "pengguna").slice(0, 30), data: payload },
      { onConflict: "user_id" }
    );
    if (error) throw fail(error);
    return true;
  }

  // Menghapus akun Auth beserta baris datanya (fungsi SQL delete_my_account).
  async function deleteAccount() {
    const { error } = await client.rpc("delete_my_account");
    if (error) throw fail(error);
    try { await client.auth.signOut({ scope: "local" }); } catch { /* akun sudah tidak ada */ }
  }

  window.FSKDB = { init, onAuthChange, signUp, signIn, signOut, reauth, getUserData, saveUserData, deleteAccount };
})();
