# FastSenKam — Riwayat Perbaikan

Tanggal: 15 Desember 2026

## Perubahan pada sesi ini

### Memperbaiki pemuatan konfigurasi Supabase
- Menambahkan pemanggilan `env.js` di `index.html`.
- Memastikan urutan pemuatan: pustaka Supabase CDN → `env.js` → `database.js`.
- `env.js` tetap dibuat otomatis oleh `node build.js` dari environment variable `SUPABASE_URL` dan `SUPABASE_KEY`; file tersebut tidak disimpan dalam ZIP karena berisi konfigurasi proyek milik pemilik aplikasi.

## Cara menjalankan build

1. Siapkan `SUPABASE_URL` dan `SUPABASE_KEY` sebagai environment variable, atau isi file `.env` lokal (jangan unggah `.env` ke repositori publik).
2. Jalankan `node build.js` dari folder proyek.
3. Deploy isi folder `dist/` sesuai konfigurasi hosting.

Contoh isi `.env` lokal:

```env
SUPABASE_URL=https://PROJECT_ID.supabase.co
SUPABASE_KEY=YOUR_SUPABASE_PUBLISHABLE_OR_ANON_KEY
```

## Batas pemeriksaan

- Perbaikan ini mengatasi urutan pemuatan konfigurasi yang sebelumnya membuat `window.__ENV` tidak tersedia saat `database.js` dijalankan.
- ZIP sumber tidak menyertakan kredensial Supabase, sehingga koneksi nyata belum dapat diuji dari sini.
- Fitur jadwal Aladhan, lokasi otomatis/manual, skema database, RLS, dan pengingat belum diubah dalam perbaikan ini. Perlu pengujian terpisah sebelum dinyatakan berfungsi.
