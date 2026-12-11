# Selesai: Seed Parity Dataset Demo

Dokumentasi implementasi dataset parity dan golden test deterministik untuk demo workspace.

## Ringkasan Fitur
- Skrip seed deterministik di `scripts/seed-demo.ts` (`bun run db:seed`).
- Tenant terisolasi `00000000-0000-4000-8000-000000000001` dengan akun `act_demo_funnellens` dan admin `demo@funnellens.test`.
- Dataset parity lengkap: 3 campaign (Prospecting wa, Retargeting wa, Website Checkout web), 11 ad creatives, 11 ads, 63 hari metrik `ad_insights_daily` (693 baris), 8 leads (3 HOT, 3 WARM, 2 COLD) dengan median reply time 1440 detik (24 menit), 7 response types terwakili, breakdown segments, pixel sources & tracking health, serta 5 insight alerts.
- Bukti sumber (source evidence) agar `/api/sources` dan `/api/settings` melaporkan `connected`, bukan `simulation`:
  - `sync_runs`: 3 baris untuk `act_demo_funnellens` — `master` SUCCESS (28 baris), `insights` SUCCESS (693 baris, rentang 2026-09-24..2026-11-25), dan satu `insights` FAILED dua hari lebih lama (rate limit) sebagai riwayat yang sudah tersuperseded.
  - `ad_accounts.last_sync_at` / `last_sync_error` diisi seperti yang ditulis `AdAccountRepository.recordSyncOutcome`.
  - `meta_connection`: satu koneksi milik admin demo, token disimpan sebagai ciphertext AES-256-GCM (`@shared/crypto`) sehingga pembacaan lewat `MetaConnectionRepository` menghasilkan plaintext `demo-meta-access-token`; scope `ads_read`, `ads_management`, `business_management`, `read_insights`; kedaluwarsa 60 hari.
  - `wa_session`: satu sesi `ready` (`00000000-0000-4000-8000-000000000010`) + `wa_phone` `OPENWA` `6281234567890` terikat ke akun demo.
- Timestamp baris sumber memakai `now() - interval ...` supaya workspace demo tetap terlihat hidup setiap kali seed diulang; baris lama dihapus lebih dulu sehingga seed tetap idempoten.
- Golden test `tests/integration/seed-parity.test.ts` mengunci angka seluruh endpoint analitik plus status kedua sumber.

## Verifikasi
- `bun run db:seed` dijalankan berulang kali idempoten tanpa duplikasi baris.
- Seluruh unit & integration test (256 tests) lulus 100%.
