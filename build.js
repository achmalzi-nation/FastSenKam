// Membuat folder dist/ (situs + env.js) dari environment variable. Jalankan sebelum deploy:
//   node build.js
// Variabel yang dibaca: SUPABASE_URL dan SUPABASE_KEY (publishable/anon key).
// Untuk uji lokal, boleh isi file .env (lihat .env.example); variabel sistem lebih diutamakan.
const fs = require("fs");

if (fs.existsSync(".env")) {
  for (const line of fs.readFileSync(".env", "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}

const url = (process.env.SUPABASE_URL || "").trim();
const key = (process.env.SUPABASE_KEY || "").trim();

if (!/^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(url)) {
  console.error("SUPABASE_URL belum diisi atau formatnya salah. Contoh: https://abcdefgh.supabase.co");
  process.exit(1);
}
if (!key) {
  console.error("SUPABASE_KEY belum diisi.");
  process.exit(1);
}
if (/service_role|sb_secret_/.test(key) || /"role"\s*:\s*"service_role"/.test(Buffer.from(key.split(".")[1] || "", "base64").toString())) {
  console.error("Itu kunci rahasia (service_role/secret). Jangan dipakai di frontend. Pakai publishable atau anon key.");
  process.exit(1);
}

const envJs = `// Dibuat otomatis oleh build.js. Jangan diedit.\nwindow.__ENV = ${JSON.stringify({ SUPABASE_URL: url, SUPABASE_KEY: key })};\n`;

// Keluarkan hanya file situs ke dist/ (build.js, .env, dan folder supabase tidak ikut tayang).
fs.rmSync("dist", { recursive: true, force: true });
fs.mkdirSync("dist");
for (const f of ["index.html", "style.css", "app.js", "database.js"]) fs.copyFileSync(f, `dist/${f}`);
fs.writeFileSync("dist/env.js", envJs);
console.log("dist/ siap untuk", url);
