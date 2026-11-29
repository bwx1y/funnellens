# FunnelLens — Backend Technical Specification
## Subscription Entitlements, Rate Limiting & Analysis Quota

| Metadata | Keterangan |
|---|---|
| Versi | v1.0 — proposal implementasi pilot |
| Tanggal | 29 November 2026 |
| Audience | Backend developer, QA, product owner, frontend developer |
| Stack | Bun + Elysia.js; database transaksional; background worker + durable queue |
| Referensi bisnis | `FunnelLens_Master_Business_Research_01-05_Nov2026.docx`, Research 05.4–05.11, khususnya 05.6–05.8 |
| Status | Kandidat pricing dan entitlement; belum price list final, belum hasil load test |

> **Tujuan:** mengimplementasikan pembatasan penggunaan FunnelLens secara server-side, konsisten dengan pricing Research 05. Jangan menerapkan sekadar rate limiter HTTP. Pembatasan harus mencakup hak akses paket, kapasitas integrasi, kuota bulanan, refresh 24 jam, concurrency, biaya provider, dan pencatatan penggunaan yang dapat diaudit.
>
> **Batas spesifikasi:** dokumen Research 05 telah diperiksa. Nama route, tabel, folder, role, threshold operasional, dan aturan lifecycle terperinci di bawah merupakan usulan engineering, bukan hasil audit repository. PostgreSQL dipakai sebagai contoh SQL; adaptasikan ke DB/ORM aktual. Model ID `gemini-3.1-flash-lite` adalah baseline Research 05, bukan konfirmasi model runtime. Contoh kode adalah kontrak/pseudocode TypeScript, bukan patch siap deploy. Tidak ada perubahan repository atau deployment dalam pekerjaan ini.

---

## 1. Tujuan dan non-goals

### 1.1 Tujuan

- Memastikan pelanggan mendapat ketiga intelligence pillars (Funnel, Audience, Creative) sesuai kapasitas paket, bukan mengunci seluruh nilai produk di paket termurah.
- Mengontrol pemakaian Gemini berdasarkan pemicu dan ukuran analisis aktual, bukan jumlah lead unik semata.
- Menjamin dua worker, webhook duplikat, refresh bersamaan, dan retry tidak menghabiskan kuota secara ganda.
- Memisahkan biaya AI internal, unit yang ditagihkan ke saldo pelanggan, dan batas provider.
- Menyediakan saldo real-time, freshness hasil, peringatan, serta audit trail agar FE dapat menampilkan informasi yang benar.
- Menjaga tenant isolation: agensi berbagi kuota, bukan berbagi data lintas bisnis tanpa hak akses.

### 1.2 Non-goals pilot

Tidak membangun campaign execution, outbound WhatsApp automation, model AI lokal, kredit tanpa batas, auto-overage, white-label/report export yang belum dijanjikan, atau upgrade otomatis yang menimbulkan tagihan. FunnelLens tetap read-only terhadap Meta. Billing provider dan metode pembayaran mengikuti sistem aktual; spesifikasi ini mendefinisikan kontrak entitlement setelah pembayaran tervalidasi.

## 2. Istilah dan keputusan arsitektur

| Istilah | Definisi |
|---|---|
| Organization / billing entity | Satu pelanggan pembayar; unit penagihan, subscription dan pool kuota. |
| Workspace | Satu bisnis/brand. Entitlement mengatur jumlah workspace dan koneksi terotorisasi. |
| Entitlement | Hak akses fitur dan kapasitas berdasarkan versi paket aktif. |
| Audience unit | Unit analisis percakapan berbasis token dengan pembulatan per request sukses; bukan 1 lead atau 1 pesan. |
| Creative slot | Satu analisis aset baru/versi aset berubah yang berhasil; bukan jumlah iklan aktif. |
| Daily slot | Satu refresh logis untuk ads atau LP per siklus 24 jam per workspace. |
| Usage ledger | Pencatatan grant, reserve, consume, release, adjustment, expiry. |
| Cost ledger | Pencatatan semua attempt berbiaya provider, termasuk gagal dan retry. |
| Rate limit | Batas kecepatan permintaan per waktu; tidak sama dengan kuota langganan. |
| Reservation | Unit yang ditahan sementara sebelum menjalankan pekerjaan AI untuk mencegah overspend. |

**Prinsip utama:** semua jalur yang melakukan inference (scheduler, webhook, internal admin, API manual, replay job) wajib masuk melalui satu `AnalysisAdmissionService` / `MeteredAIService`. Tidak boleh ada pemanggilan Gemini langsung dari controller atau job tanpa admission, rate limiter, dan cost ledger.

```mermaid
flowchart TD
    A[API / WhatsApp webhook / Scheduler] --> B[Auth atau verifikasi provider]
    B --> C[Tenant resolution + entitlement]
    C --> D[Durable job dan idempotency key]
    D --> E[Worker: cek versi data + quota + rate limits]
    E --> F[Preflight token dan reserve atomik]
    F --> G[Gemini API melalui AI gateway]
    G --> H[Validasi JSON + telemetry]
    H --> I[Transaksi settle ledger dan simpan hasil]
    E --> J[Blocked / deferred; alasan dan freshness]
    H --> K[Failure: cost ledger, release atau reconcile]
```

## 3. Matriks entitlement paket (Research 05.8)

### 3.1 Paket berbayar dan trial

| Entitlement | Starter | Growth | Agency | Trial (usulan pilot) |
|---|---:|---:|---:|---:|
| Harga per bulan | Rp149.000 | Rp299.000 | Rp449.000 | Gratis 14 hari |
| Workspace aktif | 1 | 1 | 4 | 1 |
| Meta ad account / workspace | 1 | 1 | 1 | 1 |
| Pixel/dataset / workspace | 1 | 1 | 1 | 1 |
| Koneksi WABA / workspace | 1 | 1 | 1 | 1 |
| Audience analysis unit / billing period | 1.000 | 4.500 | 4.000 shared | 100 total selama trial |
| Creative slot / billing period | 10 | 25 | 40 shared | 3 total selama trial |
| Ads AI refresh / workspace | 1 setiap 24 jam | 1 setiap 24 jam | 1 setiap 24 jam | 1 setiap 24 jam |
| LP event AI refresh / workspace | 1 setiap 24 jam | 1 setiap 24 jam | 1 setiap 24 jam | 1 setiap 24 jam |
| Maks. daily logical calls / workspace | 2 | 2 | 2 | 2 (bounded refresh) |
| Funnel Intelligence | Core | Core | Core | Core dalam kuota |
| Audience Intelligence | Core | Core | Core | Core dalam kuota |
| Creative Intelligence | Core | Core | Core | Core dalam kuota |
| Multi-client management | Tidak | Tidak | Ya | Tidak |
| Top-up 1.000 audience unit | Rp59.000 | Rp59.000 | Rp59.000 shared | Tidak (usulan) |
| Workspace add-on | Upgrade plan | Upgrade plan | Rp99.000/bln per workspace | Tidak |

Trial memerlukan approval untuk data nyata. Istilah 1 WABA connection di atas mengikuti Research 05; rincian nomor WhatsApp per koneksi belum disepakati. Rekomendasi pilot: satu nomor terotorisasi per workspace agar cost model tidak meluas; jadikan konfigurasi, jangan hardcode sebagai keputusan bisnis final. Jika akun/pixel/nomor belum terkoneksi, fitur yang memerlukannya menampilkan `NOT_CONNECTED`, bukan error kuota. Satu koneksi boleh diganti setelah koneksi lama dinonaktifkan secara sah; penggantian tidak mereset pemakaian.

**Agency add-on:** satu pembelian workspace recurring Rp99.000/bln memberi tambahan 1 slot workspace, 1.000 Audience units dan 10 creative slots per periode, serta jatah daily refresh untuk workspace baru. Pool Audience dan Creative tetap shared di organization. Contoh: Agency + 2 add-on = Rp647.000/bln, 6 workspace, 6.000 audience units, 60 creative slots, maksimum 12 logical daily calls per siklus untuk seluruh workspace (masing-masing tetap maksimal 2).

**Jangan mengubah unit menjadi jumlah leads.** Growth dapat memiliki 500 lead dengan 10 bubble inbound per lead, tetapi 4.500 unit belum tentu cukup jika prompt, riwayat atau output lebih panjang.

### 3.2 Konfigurasi plan version

Simpan plan catalog secara versioned. Subscription menunjuk immutable `plan_version_id`; perubahan harga atau kuota baru tidak mengubah periode aktif secara diam-diam. Money disimpan integer IDR (bukan float). FE tidak boleh memasok harga/limit yang dipercaya BE.

```ts
// domain/billing/plan-catalog.ts — seed konfigurasi, bukan source of truth dari FE
export const PLAN_V1 = {
  STARTER: { priceIdr: 149000, workspaces: 1, audienceUnits: 1000, creativeSlots: 10, multiClient: false },
  GROWTH:  { priceIdr: 299000, workspaces: 1, audienceUnits: 4500, creativeSlots: 25, multiClient: false },
  AGENCY:  { priceIdr: 449000, workspaces: 4, audienceUnits: 4000, creativeSlots: 40, multiClient: true },
  TRIAL:   { priceIdr: 0, workspaces: 1, audienceUnits: 100, creativeSlots: 3, multiClient: false },
} as const;
export const ADDONS_V1 = {
  AUDIENCE_TOPUP: { priceIdr: 59000, units: 1000, validDays: 30, recurring: false },
  AGENCY_WORKSPACE: { priceIdr: 99000, workspaces: 1, units: 1000, creatives: 10, recurring: true },
} as const;
export const ANALYSIS_POLICY_V1 = {
  minInboundBubbles: 2, // asumsi Research 05: konfirmasi dengan implementasi saat ini
  refreshIntervalSeconds: 86400,
  metrics: { maxInput: 4000, maxOutputIncludingThinking: 800 },
  creative: { maxInput: 5000, maxOutputIncludingThinking: 400 },
  audience: { inputPerUnit: 1500, outputPerUnit: 300 },
} as const;
```

Quota service menghitung effective entitlement dari plan aktif + add-on aktif + grant top-up yang belum kedaluwarsa. Semua perubahan versi dicatat. Hak akses berdasarkan membership dan role tetap diperiksa terpisah dari plan.

## 4. Feature gating per modul

| Modul | Aksi | Guard / counter | Jika batas tercapai |
|---|---|---|---|
| Overview & Ads data | Baca metrik, breakdown, insight lama | Auth + workspace ACL, HTTP rate limit | Tetap bisa membaca data yang sah; freshness dilabeli. |
| Funnel Intelligence | Hitung funnel deterministik, pipeline, deteksi kebocoran dari data tersimpan | ACL + query/compute limits; tidak memotong Audience unit | Hasil komputasi tetap berjalan dalam batas infra. |
| Funnel / Ads metrics AI | Generate diagnosis metrik teragregasi | Daily ads slot, input 4.000 / output+thinking 800 | Kembalikan snapshot terakhir; no extra AI call. |
| Funnel / LP events AI | Generate diagnosis event LP | Daily LP slot, input 4.000 / output+thinking 800 | Sama; bila pixel hilang jangan panggil AI. |
| Audience / Leads directory & detail | Baca pesan, temperatur, evidence, history | ACL + API limit + retention | Baca hasil terakhir; label `STALE` atau `NOT_ANALYZED`. |
| Audience / Lead classification | Analisis awal atau ulang saat inbound baru | Shared org Audience units + lead revision + worker limit | Ingestion lanjut; job `BLOCKED_QUOTA`. |
| Creative / leaderboard, compare | Ranking dan perbandingan deterministik dari data yang ada | ACL + query limits | Jangan menagih lagi untuk read/cached compare. |
| Creative / AI asset analysis | Analisis aset baru atau berubah | Creative slots + hash + input 5.000 / output+thinking 400 | Tampilkan hasil lama atau `NOT_ANALYZED`. |
| Creative / extra AI comparison | Narasi tambahan AI lintas kreatif | **Belum ada budget terpisah di Research 05** | Pilot: pakai narasi daily yang sudah dianggarkan atau komputasi deterministik. Jangan buat AI endpoint bebas. Jika perlu, revisi packaging dan cost model sebelum aktif. |
| Workspace & integration | Buat workspace, hubungkan akun/pixel/WABA | Capacity check atomik + permission | `WORKSPACE_LIMIT_REACHED` / `CONNECTION_LIMIT_REACHED`. |
| Billing / add-on | Tambah slot atau top-up | Owner/billing admin, plan valid, payment verified | Tidak mengubah saldo sampai pembayaran sah. |

**Keputusan yang perlu dipertahankan:** daily metrics dan creative memiliki kuota sendiri. Jangan memotong 1.000/4.500/4.000 Audience units untuk daily refresh atau analisis kreatif yang sudah termasuk paket. Jika quota Audience habis, dua fitur lain tetap berfungsi selama entitlement dan kuota masing-masing tersedia.

## 5. Audience Intelligence — rumus dan aturan unit

### 5.1 Trigger analisis

Baseline sesuai Research 05: analisis dimulai setelah minimal dua bubble inbound dari lead, lalu analisis ulang saat ada inbound baru. User sebelumnya menyebut dua bubble chat; jika kode ternyata menghitung gabungan inbound dan outbound untuk ambang pertama, sesuaikan policy `minInboundBubbles` menjadi rule total conversation dan jalankan ulang cost model. Outbound CS tetap disimpan sebagai konteks, tetapi bukan trigger mandiri menurut baseline. Status delivery/read receipts, media tanpa teks yang dapat dianalisis, webhook duplikat, dan event edit yang tidak mengubah konten tidak otomatis memicu inference. Ketentuan media/edits harus didefinisikan sebelum diproduksikan.

Untuk n bubble inbound dalam cohort baru, tanpa debounce dan tanpa retry, `requests = max(0, n - 1)`. Lead lama yang kembali aktif pada bulan berikutnya dihitung berdasarkan event aktual. Satu lead bisa mendapat beberapa analisis. Tidak ada reset temperatur karena reset billing.

### 5.2 Metering formula

```ts
export function unitsFor(inputTokens: number, outputAndThinkingTokens: number): number {
  for (const n of [inputTokens, outputAndThinkingTokens]) {
    if (!Number.isSafeInteger(n) || n < 0) throw new Error('INVALID_TOKEN_COUNT');
  }
  return Math.max(1, Math.ceil(inputTokens / 1500), Math.ceil(outputAndThinkingTokens / 300));
}
```

Hanya panggil rumus untuk logical analysis yang sukses, bukan untuk read cache, event tidak eligible atau failed inference. Per request gunakan MAX (bukan SUM) dari pembulatan input/output. `inputTokens` termasuk instruksi, konteks percakapan, schema/overhead yang dihitung provider. Output = visible response + thinking billable, sesuai adapter API, tanpa double-count. Cached input merupakan bagian input untuk unit; tarif cost ledger boleh berbeda bila caching benar-benar digunakan.

| Input | Output termasuk thinking | Unit |
|---:|---:|---:|
| 600 | 150 | 1 |
| 1.500 | 300 | 1 |
| 1.501 | 150 | 2 |
| 900 | 301 | 2 |
| 2.500 | 400 | 2 |
| 4.800 | 650 | 4 |

Contoh: 5 bubble inbound dengan masing-masing request masuk batas 1 unit → 4 unit; 100 lead seperti itu → 400 unit. Bila 500 lead × 10 bubble dan setiap request 1 unit → 4.500 unit. Research 05 heavy scenario: 1.500 lead × 20 bubble → 28.500 requests, tetapi 34.500 unit setelah pembulatan input.

### 5.3 Reservasi dan settlement

1. Buat prompt final dari canonical conversation yang sah, masking PII, schema/prompt version tetap; text percakapan dianggap data tidak tepercaya, bukan instruksi.
2. Hitung token input preflight dengan adapter `countTokens` pada request yang semirip mungkin dengan inference. Ukur selisih preflight vs `usageMetadata` dalam benchmark (termasuk schema dan system prompt). Tambahkan safety allowance terukur. Jika preflight gagal, gunakan bounded estimate yang terbukti aman atau defer; jangan menebak dari panjang karakter sebagai dasar billing final.
3. Pilih batas output termasuk thinking yang sudah diverifikasi untuk model dan SDK aktual. Set satu candidate, tanpa grounding/tool calls yang tidak dianggarkan. `maxOutputTokens` dan thinking configuration tidak boleh dianggap hard cost bound sebelum dites untuk model aktual. Jika output+thinking tidak dapat dibatasi, nonaktifkan paid inference untuk flow itu hingga ada pengendalian biaya aman.
4. `reserveUnits = unitsFor(boundedInput, boundedOutputAndThinking)`; cek saldo org, subscription, version lead, daily attempt budget, provider RPM/TPM/RPD, dan concurrency. Jika insufficient, jangan panggil AI.
5. Reserve atomik, jalankan inference di luar transaksi, catat setiap attempt dan hasilnya.
6. Setelah respons valid dan masih relevan, settle actual units dari metadata, konsumsi sesuai ledger, release selisih, simpan classification + evidence + insight + version dalam satu transaksi. Jika hasil tidak valid atau tidak digunakan (superseded), release customer reservation sesuai kebijakan pilot; biaya provider tetap dicatat.
7. Jika metadata hilang, status `RECONCILE_REQUIRED`; jangan menebak saldo final dan jangan kirim ulang call tanpa kontrol. Bila actual units melebihi reserve, jangan membuat saldo negatif atau tagihan tambahan tersembunyi; tanggung delta internal, beri alarm, pause policy/provider yang bermasalah, lakukan rekonsiliasi. Ini kondisi exception, bukan perilaku normal.

Contoh reserve 2 unit, input aktual 1.200 dan output+thinking 220 → settle 1 unit, release 1. Jika 2 worker berebut 1 unit terakhir, hanya satu boleh berhasil reserve.

### 5.4 Biaya per unit sebagai guardrail internal

Baseline simulasi R05: $0,25/1M input, $1,50/1M output+thinking, kurs anggaran Rp17.000/USD. Batas biaya inference 1 unit pada tarif itu = Rp14,025; dengan reserve 20% = Rp16,83. Ini bukan harga jual per token dan bukan batas biaya provider yang dijamin. Retry, schema overhead, cache, pajak, model lain, rate perubahan harga dan error dapat mengubah biaya. Tarif model versioned di cost ledger; perubahan tarif tidak otomatis mengubah unit pelanggan pada periode aktif.

## 6. Daily Ads & Landing Page Event analysis

### 6.1 Refresh 24 jam

- Satu logical job untuk `ADS_METRICS`, satu untuk `LP_EVENTS`, per workspace per cycle. Total maksimal 2 logical jobs/workspace/24 jam, masing-masing satu successful generation. Tidak boleh membuat satu inference per campaign/adset/ad secara default.
- Siklus ditambatkan ke waktu aktivasi/anchor workspace dalam UTC. Simpan `next_eligible_at` dan `cycle_start_at`. Buat aturan rolling cooldown per jenis berdasarkan waktu dispatch pertama sehingga tidak bisa menyegarkan dua kali berdekatan di batas hari. Retry pada job yang sama mengikuti kebijakan retry, bukan daily generation baru. Jangan me-replay beberapa siklus yang terlewat; refresh latest snapshot saja jika eligible.
- Scheduler scan due workspace, stagger+jitter untuk menghindari burst seluruh tenant. Unique key `(workspace_id, feature, cycle_id)`; persistent lock. Jalankan pekerjaan yang sama meskipun ada beberapa scheduler instance.
- Data sync Meta terpisah dari inference. Jadwal sync/ingestion mengikuti kebutuhan produk dan limit provider; user refresh dashboard tidak boleh memicu call Gemini. Jika data belum lengkap/terlalu lama, return `DATA_NOT_READY` dan jadwalkan ulang sesuai budget. Bila tidak berubah signifikan, usulan reuse snapshot dengan `evaluated_at` baru dan `analyzed_at` asli, tidak memaksa AI call.
- Manual tombol refresh insight tidak membuka kuota baru. FE hanya request latest data/status atau enqueue job yang eligible. Kembalikan `nextRefreshAt` bila belum eligible.

### 6.2 Payload, kualitas, biaya

Batas per logical inference: 4.000 input, 800 output+thinking. Kode menghitung CTR/CPC/CPQL/funnel conversion, baseline, dan kandidat leakage; AI menjelaskan data teragregasi. Jangan kirim raw event seluruh bulan atau mengarang angka. Bila data tidak muat, ranking/aggregation dan deterministic compression yang diuji; jangan memecah menjadi 10 call tanpa perubahan budget. Missing data != nol. LP Pixel/event data agregat bukan rekonstruksi sesi individual.

Pada 30 hari dan 2 calls/hari: 60 logical calls × (4.000 × $0,25 + 800 × $1,50)/1 juta × Rp17.000 = Rp2.244 raw/workspace, Rp2.693 dengan reserve 20%. Pada 31 hari aktual jumlah dapat berbeda. Retry dan token provider di cost ledger. Trial 14 hari memiliki maksimal 28 logical calls (2 per siklus); daily cap tidak dikonversi menjadi saldo Audience.

## 7. Creative Intelligence — slot aset dan dedup

- Analisis hanya versi aset baru/berubah yang eligible. `content_fingerprint` dihitung dari canonical copy/caption, media hash atau stable asset version dan input konten relevan. Perubahan performa iklan saja tidak membuat konten baru; evaluasi performa deterministik/daily insight memakai hasil yang sama.
- Dedup dalam workspace; ad ID berbeda dengan materi yang sama dapat reuse analisis jika konteks analisis konten identik. Jangan reuse hasil lintas tenant. `analysis_key = workspace + content_fingerprint + analysis_type + policy_version`. Rebuild internal akibat prompt/model upgrade bukan customer-paid creative baru tanpa persetujuan; gunakan ops budget.
- Reserve satu creative slot sebelum extraction/inference; settle satu slot setelah hasil valid, refund/release bila gagal. Slot Agency shared. Maksimal 5.000 input + 400 output/ thinking untuk satu creative inference; tidak membagi satu aset menjadi banyak call tersembunyi.
- Ekstraksi audio/OCR/transkripsi lokal yang berat wajib memiliki file size/duration, CPU time, storage, dan concurrency limit. Usulan pilot: konfigurasi batas setelah benchmark, jangan hardcode angka durasi seolah sudah ada dalam paket. Analisis multimodal video panjang atau layanan transkripsi berbayar belum termasuk harga terukur; gunakan `CREATIVE_REVIEW_REQUIRED` atau tolak sebelum pekerjaan mahal. Fallback metadata/copy jika aset tidak dapat diakses, dengan coverage label.
- Comparison cached atau deterministic tidak memotong slot kreatif. Generate narasi comparison baru harus memakai kapasitas yang sudah didefinisikan pada bagian 4; jangan membiarkan inference tanpa budget.

## 8. Subscription lifecycle, quota reset, add-on

### 8.1 Billing period dan status

Gunakan interval `[period_start, period_end)` dari billing provider/DB, bukan awal bulan kalender dan bukan 30 hari tetap untuk setiap subscription. Semua timestamp UTC; FE dapat menampilkan WIB. `TRIALING`, `ACTIVE` mengizinkan generation sesuai hak; `PAST_DUE`, `SUSPENDED`, `EXPIRED`, `CANCELED` setelah effective end tidak mengizinkan job AI baru (grace period jika ada wajib diberi batas eksplisit). Cancellation terjadwal tetap ACTIVE hingga period_end. Read-only history/export data mengikuti ACL, kebijakan retention, dan status yang diizinkan. Jangan menganggap data berhak diakses selamanya.

### 8.2 Kebijakan yang direkomendasikan (perlu approval produk)

| Event | Aturan |
|---|---|
| Renewal sukses | Buat billing period baru dan grants baru tepat sekali. Included allowance lama berakhir; tidak rollover. |
| Reset periode | Tidak hapus ledger/hasil. Pending job yang belum reserve harus memilih periode baru. Reservation yang valid sebelum period_end boleh diselesaikan pada grant asal jika operasi sudah dispatched, tidak memindahkan biaya ke periode baru. |
| Top-up | 1.000 unit Rp59.000; grant 30 hari sejak pembayaran sah, independen dari period_end. Hanya spend jika subscription aktif. Tidak auto-charge/auto-renew. Sisa expired tidak dapat digunakan. |
| Consumption order | Gunakan grant dengan expiry paling dekat; tie: included dulu, kemudian grant id stabil. Reserve dapat mengambil beberapa grant dalam satu transaksi. |
| Upgrade mid-cycle | Usulan: pembayaran prorata selisih harga untuk sisa periode; slot workspace naik segera setelah pembayaran. Grant tambahan = floor((new included − old included) × remaining fraction) untuk unit/creative, jika positif. Pemakaian sebelumnya tidak dihapus. Finalisasi kebijakan rounding dan price/tax provider. |
| Agency workspace add-on | Pembelian recurring; slot aktif setelah pembayaran. Usulan prorata kuota 1.000 unit/10 creative untuk sisa periode (floor), penuh pada renewal; tampilkan exact grant sebelum checkout. |
| Downgrade / remove add-on | Efektif saat renewal. Sebelum berlaku, pelanggan pilih workspace mana dipertahankan. Nonaktifkan surplus, jangan hapus data diam-diam. |
| Trial selesai | Stop inference otomatis dan live sync sesuai consent/retention; history read-only jika berhak. Conversion ke paid membuat grant baru, trial tidak carryover. Satu trial per organization/identity yang diverifikasi; cegah abuse. |
| Refund/chargeback | Revoke unspent grant secara atomik; jangan membuat saldo negatif. Jika sudah dipakai, tandai dispute/debt internal dan suspend generation sesuai kebijakan. Audit seluruh adjustment. |

Pada upgrade yang melibatkan perubahan entitlement nonmonotonik (Growth 4.500 → Agency 4.000), jangan otomatis mengurangi grant berjalan. Pertahankan entitlement quota periode lama + delta positif saja, preview perubahan pada renewal. Slot tambahan tetap aktif setelah upgrade. Kebijakan tersebut usulan agar tidak mencabut saldo yang sudah dibayar.

Pembayaran hanya dipercaya dari webhook signature-valid + verifikasi transaction ID, product SKU, amount, currency, status, billing entity. Jangan percaya `success=true` dari FE atau grant dari redirect checkout. Unique purchase/event keys mencegah grant ganda. Admin adjustment memerlukan reason, actor, approval/audit; tidak boleh edit saldo langsung tanpa ledger.

## 9. Rancangan database (logical model)

Adaptasikan ke tabel yang sudah ada. Gunakan database transaksional sebagai source of truth. Redis opsional untuk short-window rate limit, bukan saldo langganan authoritative. Untuk pilot AWS Lightsail, DB queue/outbox dapat digunakan tanpa Redis tambahan. PostgreSQL di bawah hanya contoh; jangan migrasi engine tanpa persetujuan.

| Tabel | Field inti / constraint |
|---|---|
| `organizations`, `memberships`, `workspaces` | org_id, user_id, role, workspace ACL, status; FK dan index tenant. |
| `workspace_connections` | workspace_id, type, external_id, status; unique active slot per type; encrypted credentials terpisah. |
| `plan_versions` | plan_code, version, price_idr, entitlement_json; immutable setelah published. |
| `subscriptions`, `billing_periods` | org_id, plan_version_id, state, period_start/end, provider_ref, cancellation; satu active period sesuai aturan. |
| `purchases`, `subscription_addons` | org_id, sku, verified_payment_ref UNIQUE, active_from/to, qty, amount_idr, state. |
| `quota_grants` | org_id, resource (`AUDIENCE_UNIT`, `CREATIVE_SLOT`), grant_key UNIQUE, total, consumed, reserved, revoked, starts_at, expires_at, period_id nullable, source. |
| `quota_reservations` | org_id, logical_job_id, state, lease_expires_at, dispatched_at, settled_at; unique logical job; reopen retry hanya melalui state transition sah. |
| `reservation_allocations` | reservation_id + grant_id PK, reserved_qty, settled_qty; FK org scoped. |
| `usage_ledger` | append-only event_id/key UNIQUE, org_id, workspace_id, job_id, grant_id, type, quantity, actor, reason, policy_version, timestamp. |
| `analysis_jobs` | org/workspace, kind, logical_key UNIQUE, source_revision, state, attempt_count, run_after, lease_token, lease_until, reservation_id, result_ref, reason. |
| `ai_attempts` | unique job_id + attempt_no, model_id/version, prompt_version, actual/predicted tokens, cache/thoughts, usage_status, price_version, cost_microusd, provider_response_id, finish_reason, latency, status. |
| `daily_refresh_state` | workspace_id + kind UNIQUE, anchor, cycle, next_eligible_at, active_job_id, last_success_at, last_data_at. |
| `creative_analysis_versions` | workspace_id, fingerprint, analysis_type, policy_version UNIQUE combination, result_ref. |
| `webhook_inbox`, `outbox_events` | provider, event_key UNIQUE per connection, sanitized metadata, process status; outbox transactionally persisted. |
| `rate_limit_buckets`, `budget_counters` | scoped key, bucket/window, counter, expiry; atomically updated. |

Constraint setiap grant: `total >= consumed + reserved + revoked`, nilai seluruhnya nonnegative integers. Available = total − consumed − reserved − revoked untuk grants aktif. Expired grants tidak eligible meskipun available historis > 0. Query/filter harus menyertakan org_id; foreign key komposit atau RLS sebagai defense in depth. Jangan izinkan `workspace_id` yang org-nya berbeda dari org pada ledger.

```sql
-- Potongan contoh PostgreSQL (sesuaikan FK dan tipe ID existing)
CREATE TABLE quota_grants (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL,
  resource text NOT NULL CHECK (resource IN ('AUDIENCE_UNIT','CREATIVE_SLOT')),
  grant_key text NOT NULL UNIQUE,
  total integer NOT NULL CHECK (total >= 0),
  consumed integer NOT NULL DEFAULT 0 CHECK (consumed >= 0),
  reserved integer NOT NULL DEFAULT 0 CHECK (reserved >= 0),
  revoked integer NOT NULL DEFAULT 0 CHECK (revoked >= 0),
  starts_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  CHECK (expires_at > starts_at),
  CHECK (consumed::bigint + reserved + revoked <= total)
);
CREATE INDEX quota_grants_pool_idx
  ON quota_grants(org_id, resource, expires_at, id);

-- Di dalam transaksi, setelah lock organization dan verifikasi entitlement:
SELECT id, total - consumed - reserved - revoked AS available
FROM quota_grants
WHERE org_id = $1 AND resource = $2
  AND starts_at <= $3 AND expires_at > $3
ORDER BY expires_at, id
FOR UPDATE;
-- Alokasikan dalam urutan kebijakan. Jika SUM available < kebutuhan: rollback.
-- Untuk setiap grant yang dialokasikan:
UPDATE quota_grants SET reserved = reserved + $2
WHERE id = $1 AND org_id = $3
  AND total - consumed - reserved - revoked >= $2;
-- Pastikan affected rows = 1. Insert reservation/allocation/ledger dalam transaksi sama.
```

Gunakan timestamp DB konsisten untuk expiry. Untuk lock, tetapkan urutan tunggal: org/period → logical job → grants → reservation/allocation (atau pilih urutan lain yang konsisten di seluruh service); retry transaksi pada deadlock/serialization failure tanpa menggandakan event. Lock org untuk serialisasi kapasitas/kuota pilot dapat diterima; evaluasi contention ketika scale. Jangan tahan DB transaction selama network call. Jangan mengandalkan `SELECT SUM` kemudian update tanpa lock.

## 10. Job orchestration dan idempotency

### 10.1 Inbound WhatsApp

```mermaid
sequenceDiagram
    participant M as Meta webhook
    participant A as Elysia API
    participant D as DB inbox/outbox
    participant W as Worker
    participant Q as Quota service
    participant G as Gemini
    M->>A: Signed event
    A->>A: Verify raw-body signature + connection mapping
    A->>D: TX dedup event, append message, update revision, enqueue outbox
    A-->>M: 2xx after durable commit
    W->>D: Claim job + read latest revision
    W->>W: Threshold, ACL, debounce, token preflight
    W->>Q: Reserve units atomically
    alt quota available and admission allowed
      W->>G: Bounded inference
      G-->>W: Output + usage
      W->>D: TX persist attempt/result and settle reservation
    else denied
      W->>D: BLOCKED_QUOTA or DEFERRED_RATE_LIMIT
    end
```

Webhook tidak boleh menunggu Gemini. Verifikasi signature atas raw bytes, mapping external ID → authorized connection → org/workspace. Dedupe message ID di scope connection, bukan nomor telepon saja. Jika storage gagal, respons retriable agar provider dapat mengulang; jangan ack sebelum commit. Replay event duplikat → 2xx tanpa increment revision/kuota. Jangan menerapkan HTTP limiter umum per IP pada Meta webhook sah; gunakan signature, ukuran payload, backpressure dan kapasitas ingress tersendiri.

### 10.2 Conversation revisions

Usulan `lead_message_revision` monotonic per lead (setiap konten baru yang relevan), `last_analyzed_revision`, `last_inbound_event_id`, `last_analyzed_at`, `analysis_status`. Job key misalnya `org:workspace:lead:analysis_revision:policy_version`. Jika revision terbaru > job revision sebelum dispatch, coalesce ke versi terbaru dengan key baru, jangan mengonsumsi kuota lama. Serialize per lead agar hasil lama tidak menimpa temperatur baru. Saat inbound baru tiba selama job in-flight, simpan event; enqueue versi terbaru setelah hasil lama selesai. Update hasil menggunakan compare-and-set revision.

Usulan optimasi debounce 10 detik (rentang uji Research 05: 5–15 detik), maksimum penundaan 30 detik saat pesan terus masuk. Harus feature flag; baseline asli tetap analisis setiap inbound setelah ambang. Debounce memerlukan validasi kualitas temperatur dan freshness. Jangan menjanjikan jumlah unit yang akan dihemat sebelum pengujian.

### 10.3 State machine

```text
QUEUED -> PREPARING -> RESERVED -> DISPATCHED -> SUCCEEDED
                       |              |
                       |              +-> RETRY_WAIT -> PREPARING (bounded)
                       |              +-> RECONCILE_REQUIRED
                       |              +-> FAILED_FINAL
                       +-> CANCELED / SUPERSEDED (release if not dispatched)
PREPARING -> BLOCKED_QUOTA | DEFERRED_RATE_LIMIT | DATA_NOT_READY | PLAN_INACTIVE
```

Claim job atomik (`FOR UPDATE SKIP LOCKED` + lease/token, contoh PostgreSQL). Renew lease selama pekerjaan berlangsung; gunakan fencing token agar worker lama tidak bisa settle setelah job diambil worker baru. Reservasi lease usulan 5 menit, heartbeat 30 detik, provider timeout usulan 45 detik — harus disesuaikan dengan P95 aktual. **Jangan auto-refund job DISPATCHED saat lease habis.** Timeout/crash setelah request terkirim menghasilkan unknown outcome: simpan `RECONCILE_REQUIRED`, jangan auto-retry atau charge dua kali; reconcile dari metadata/provider dan audit internal, lalu release jika gagal/tidak ada hasil yang diberikan. Provider tidak diasumsikan memiliki exactly-once inference. Logical customer charge hanya sekali; setiap provider attempt dapat berbiaya.

### 10.4 Ketika saldo habis

- Terima chat baru secara sah, simpan canonical history dan status pending (dalam retention dan batas ingress/storage yang wajar). Tidak jalankan AI atau debit saldo negatif.
- FE tetap melihat hasil terakhir dengan status stale, jumlah revision tertinggal dan alasan `QUOTA_EXHAUSTED`. Tidak menetapkan lead Cold hanya karena tidak dianalisis.
- Saat top-up/renewal, reevaluate job latest per lead secara fair. Jangan memainkan ulang setiap bubble historis atau seluruh backlog sekaligus. Re-check eligibility, umur job, consent, data tersedia, kuota dan rate limit. Usulan recovery: gunakan revision terbaru satu kali per lead, batasi batch 50 per scan dan fair round-robin; hal ini tetap dapat mengonsumsi saldo baru. Tampilkan kebijakan ini pada FE/checkout, sediakan pause/resume di tingkat workspace untuk mencegah top-up habis tanpa ekspektasi pengguna.
- Job yang terlalu lama (usulan 7 hari) ditandai perlu recovery terkontrol, bukan auto-retry tak terbatas; history tetap mengikuti retention. Reset kuota bukan trigger analisis semua lead tanpa perubahan.

## 11. Rate limiting berlapis

Rate limiter berbeda dari quota. HTTP 100 request baca tidak berarti 100 unit. Semua angka pada tabel ini adalah **seed engineering pilot**, bukan hasil benchmark atau hak yang dijanjikan dalam harga. Nilai disimpan config dan dapat diubah oleh ops dengan audit.

| Lapisan | Scope / key | Usulan limit awal | Perilaku |
|---|---|---|---|
| Edge sebelum auth | IP valid (trusted proxy) | 120 req/menit, burst 30; sesuaikan NAT | HTTP 429 + Retry-After; request/body size cap. |
| Login/auth | IP + identifier hash | 5 attempt/menit, burst 5 | Slowdown / 429, cegah enumeration. |
| Dashboard read | user + workspace | 60 req/menit, burst 20 | 429; cached response/pagination (max 100 row/page usulan). |
| Aggregate tenant read | org | 300 req/menit, burst 60 | Cegah banyak user menghabiskan resource. |
| Analysis enqueue manual (jika diaktifkan) | user + workspace | 5/menit, burst 2 | Tidak memberi jatah inference baru; duplicate return existing job. |
| Billing mutation | user + org | 5/menit, burst 2 | Idempotency key + role; checkout tidak auto-charge. |
| Worker concurrency | per lead | 1 in-flight | Serialize revisions. |
| Worker concurrency | per workspace | 1 AI in-flight | Queue/defer, tidak charge jika belum dipanggil. |
| Worker concurrency | per organization | 2 AI in-flight | Agency tidak menguasai seluruh queue. |
| Worker concurrency | global pilot | 4 AI in-flight | Batas awal, tune dengan load test. |
| Provider | project + model | RPM/TPM/RPD aktual × headroom 80% (usulan) | Gate berdasarkan quota provider nyata; konfigurasi dari AI Studio. |
| Creative extraction | global | 1 CPU-intensive job bersamaan | Queue terpisah agar API/webhook tetap responsif. |

Implementasikan token bucket / sliding window atomik dengan Redis Lua jika sudah tersedia; untuk pilot dapat memakai atomic upsert DB untuk fixed-window dengan burst caveat (dua window dapat burst berdekatan) atau token bucket DB transaction. In-memory hanya dev/single-process best effort; jangan untuk enforcement lintas worker atau restart. Jangan percaya header X-Forwarded-For dari client; only trusted reverse proxy. Jangan memblokir OPTIONS/healthcheck internal dengan aturan yang salah; tetap lindungi endpoint yang bisa disalahgunakan.

Provider limiter harus mengetahui semua request dari project, termasuk worker, retry, preflight jika endpoint punya limit tersendiri, serta budget token. Gemini limits berlaku per project, bukan per API key; cek reset RPD provider (berbeda dari billing period dan WIB). Simpan actual input, estimated reservation dan reconcile; jangan mengatasi rate limit dengan membuat key baru. Meta rate limit/response headers mengikuti endpoint dan permission aktual; jadwalkan ulang saat throttled, bukan retry agresif. Gunakan priority/fair scheduling: webhook ingestion > quick lead classification > scheduled metrics > creative extraction, dengan aging/reserved capacity supaya daily job tidak kelaparan.

### 11.1 Retry dan circuit breaker

Usulan: maksimum 2 retry setelah attempt pertama untuk error yang diketahui aman diulang (total 3 attempts), exponential backoff + jitter, hormati Retry-After. Invalid token/auth/permission, bad request, invalid schema berulang, atau output cap violation bukan retry tanpa batas. 429 provider → defer, bukan customer quota exceeded. Timeout ambiguous → reconcile sebagaimana bagian 10. Semua attempt melewati rate/cost admission. Gunakan breaker per provider/model untuk error streak dan operator kill switch per org/feature/global.

### 11.2 Cost guard terpisah

Monthly allowance membatasi hasil pelanggan, tetapi tidak menjamin biaya inference karena kegagalan, retry dan metering uncertainty. Buat `CostBudgetService` mengontrol reserved + actual + unknown estimated cost untuk setiap org, fitur, global, harian dan billing period; biaya provider disimpan integer microUSD/decimal presisi, bukan floating-point. Anggaran awal model R05: full quota Audience × Rp16,83; creative slots × Rp37,74; daily logical calls × Rp44,88. Angka termasuk reserve 20% sebagai titik awal budget, bukan batas fisik. Gunakan tarif versioned dan exchange rate budgeting, ops budget terpisah untuk internal rerun, batas hard configurable yang sudah diuji. Reserve biaya **per attempt** sebelum call, settle dari telemetry; jika provider timeout, estimasi pending tetap menahan budget sampai reconcile. Stop inference saat budget exhausted (`AI_BUDGET_PAUSED`) tanpa debit pelanggan; baca data tetap jalan. Alert 70/90/100% cost budget dan drift actual vs model. Sediakan operator audit/approval untuk raise cap; AWS/AI Studio budget alerts tambahan bukan pengganti guard sendiri.

## 12. Service architecture dan contoh Elysia.js

### 12.1 Usulan struktur modul

```text
src/modules/billing/
  plan-catalog.ts
  subscription.service.ts
  entitlement.service.ts
  quota.service.ts
  usage-ledger.repository.ts
  payment-webhook.service.ts
src/modules/analysis/
  admission.service.ts
  analysis-policy.ts
  ai-gateway.ts
  token-meter.ts
  cost-budget.service.ts
  cost-ledger.repository.ts
  job.repository.ts
src/modules/rate-limit/
  rate-limit.service.ts
  rate-limit.middleware.ts
src/workers/
  lead-analysis.worker.ts
  daily-metrics.worker.ts
  creative-analysis.worker.ts
  quota-reconciliation.worker.ts
  billing-renewal.worker.ts
```

Re-use struktur modular existing. Service contract berikut ilustratif; auth, DB, ORM, SDK, `DomainError`, error mapper dan distributed limiter perlu diimplementasikan sesuai proyek.

```ts
// API guard: beforeHandle/guard untuk auth dan rate limit route-specific;
// tetap ulangi entitlement di worker karena queued job bisa berjalan setelah plan berubah.
import { Elysia, t } from 'elysia';

export const usageRoutes = new Elysia({ prefix: '/v1' })
  .get('/organizations/:orgId/usage', async ({ request, params }) => {
    const actor = await auth.requireSession(request);
    await acl.requireBillingUsageRead(actor, params.orgId);
    await limiter.consumeOrThrow(`usage:${actor.id}:${params.orgId}`);
    return usageService.getSnapshot(params.orgId);
  }, { params: t.Object({ orgId: t.String({ minLength: 1, maxLength: 100 }) }) })
  .post('/workspaces/:workspaceId/refresh', async ({ request, params, set }) => {
    const actor = await auth.requireSession(request);
    const workspace = await acl.requireWorkspaceAccess(actor, params.workspaceId, 'ANALYSIS_REQUEST');
    await limiter.consumeOrThrow(`refresh:${actor.id}:${workspace.id}`);
    await entitlements.assertGenerationAllowed(workspace.orgId, workspace.id);
    // Returns existing scheduled job or next eligible refresh. No direct AI call.
    const result = await dailyAnalysis.requestEligibleRefresh(workspace);
    set.status = result.enqueued ? 202 : 200;
    return result;
  });
```

Elysia menyediakan lifecycle hook `onRequest` untuk kontrol edge dan `beforeHandle` untuk validasi/authorization. Jika memakai hook scoped, uji bahwa seluruh route yang relevan benar-benar mewarisi guard. Gunakan central error mapper, bukan throw string yang menjadi HTTP 500.

```ts
// Worker orchestration — pseudocode. All state transitions are persisted and fenced.
async function handleLeadJob(jobId: string) {
  const job = await jobs.claim(jobId);
  if (!job) return;
  const eligible = await leadPolicy.prepareLatest(job);
  if (!eligible.ok) return jobs.deferOrFinish(job, eligible.reason);

  const prompt = await promptBuilder.buildMaskedPrompt(eligible.lead, eligible.revision);
  const bounds = await aiGateway.verifiedPreflight(prompt, job.policyVersion);
  const needed = unitsFor(bounds.inputUpper, bounds.outputIncludingThinkingUpper);

  // admission checks + atomic reservation with subscription/period locks
  const reservation = await admission.reserveAudience({ job, units: needed, bounds });
  if (!reservation.ok) return jobs.deferOrFinish(job, reservation.reason);

  // Dispatch only after obtaining global/provider permit and per-attempt cost reserve.
  // Persist DISPATCHED before network call; never retry ambiguous outcome blindly.
  const outcome = await aiGateway.executeMetered({ job, reservation, prompt, bounds });
  // outcome discriminated union: SUCCESS_VALID / KNOWN_FAILURE / AMBIGUOUS / SUPERSEDED
  // executeMetered writes attempt and usage telemetry even when response invalid.
  await settlement.finish({ job, reservation, outcome });
}
```

`admission.reserveAudience()` harus memeriksa ulang plan, workspace ACL/status, quota availability dan ownership, job revision, expiration/leases. Reservation + enqueue/dispatch state harus persistent. `settlement.finish()` transactional: verify fence, settle consume/release per grant, persist output + lead revision dan usage ledger, update status serta outbox alert. Jika output invalid, no customer charge. Jika known failure retriable, release/reacquire atau mempertahankan reservation sesuai satu policy yang terdokumentasi; jangan reserve berulang tanpa release. Biaya retry terpisah. Crash window antara external call dan database commit tidak dapat dihilangkan sepenuhnya: simpan provider response ID dan telemetry bila tersedia, reconcile.

## 13. API contract untuk frontend

Route di bawah usulan; gunakan authorization scope yang sesuai, bukan sekadar valid token.

| Method / endpoint | Kegunaan |
|---|---|
| GET `/v1/organizations/:orgId/entitlements` | Plan version, status, capabilities, workspace limit/add-on, current period. |
| GET `/v1/organizations/:orgId/usage` | Available/reserved/consumed per pool, top-up expiry, per-workspace breakdown. |
| GET `/v1/organizations/:orgId/usage/history` | Paginated ledger ringkas (tanpa raw chat atau prompt); role billing/admin. |
| GET `/v1/workspaces/:id/analysis-status` | Freshness, queue/blocked, last successful analysis, next refresh. |
| POST `/v1/workspaces/:id/refresh` | Idempotent request eligible daily refresh, tidak melampaui 24 jam. |
| POST `/v1/organizations/:orgId/checkout` | SKU + quantity + idempotency key; server price preview. |
| POST `/v1/webhooks/payment` | Verify payment event, grant exactly once secara logis. |
| POST `/v1/webhooks/meta` | Signed inbound; durable ingestion. |
| POST `/v1/workspaces/:id/analysis-pause` | Opsional pilot: pause/resume auto AI; tidak menghentikan ingestion yang masih sah. |

Contoh response Agency (4 workspace; satu top-up belum expired). Included dan top-up dibedakan agar expiry terlihat. `available = 5.000 − 1.200 − 30 = 3.770` pada contoh.

```json
{
  "plan": "AGENCY",
  "planVersion": "v1",
  "status": "ACTIVE",
  "period": {"start": "2026-11-15T00:00:00Z", "end": "2026-12-15T00:00:00Z"},
  "workspace": {"limit": 4, "active": 4},
  "audience": {
    "included": 4000, "topupActive": 1000,
    "consumed": 1200, "reserved": 30, "available": 3770,
    "topupGrants": [{"total": 1000, "available": 1000, "expiresAt": "2026-12-20T00:00:00Z"}],
    "scope": "ORGANIZATION_SHARED"
  },
  "creative": {"included": 40, "consumed": 15, "reserved": 1, "available": 24},
  "byWorkspace": [{"workspaceId": "ws_01", "audienceConsumed": 500}, {"workspaceId": "ws_02", "audienceConsumed": 400}, {"workspaceId": "ws_03", "audienceConsumed": 200}, {"workspaceId": "ws_04", "audienceConsumed": 100}],
  "featureAvailability": {"funnel": true, "audience": true, "creative": true}
}
```

Real implementation per grant harus mengembalikan expiry, consumed/reserved/available untuk periode dan pool yang jelas. Top-up yang expired/historical usage jangan dijumlahkan ke active grants. `featureAvailability` menunjukkan entitlement, bukan jaminan ada saldo atau data. FE membaca `analysisStatus`, bukan hanya boolean entitlement. Usage threshold 70/90/100% dihitung dari active capacity dan used+reserved; alert dedup per threshold dan period/pool, re-arm hanya bila grant baru/period baru (hindari notification spam). Jika available masih ada tetapi kurang dari estimasi satu request besar, tampilkan `requiredUnits` dan `availableUnits`.

### 13.1 Error codes dan status HTTP

| HTTP | Code | Makna / frontend |
|---:|---|---|
| 401 | `UNAUTHENTICATED` | Login kembali. |
| 403 | `FEATURE_NOT_ENTITLED` / `PLAN_INACTIVE` | Hak tidak tersedia / upgrade atau bayar; tidak auto-charge. |
| 404 | `WORKSPACE_NOT_FOUND` | Untuk objek tidak ada/tidak boleh diakses; cegah tenant enumeration. |
| 409 | `WORKSPACE_LIMIT_REACHED` / `CONNECTION_LIMIT_REACHED` | Upgrade / add-on / kelola slot. |
| 409 | `ANALYSIS_QUOTA_EXHAUSTED` / `CREATIVE_QUOTA_EXHAUSTED` | Top-up sesuai eligibility / reset. |
| 409 | `REFRESH_NOT_ELIGIBLE` | Sertakan `nextRefreshAt`; bisa juga GET status 200. |
| 422 | `DATA_NOT_READY` / `PAYLOAD_TOO_LARGE_FOR_ANALYSIS` | Koneksi/data belum cukup, atau perlu bounded context. |
| 429 | `RATE_LIMITED` | Retry-After detik; bukan ajakan upgrade kuota. |
| 503 | `AI_BUDGET_PAUSED` / `PROVIDER_TEMPORARILY_UNAVAILABLE` | Defer; status terakhir tetap tersedia. |
| 202 | `QUEUED` | Return job ID, polling/backoff. |

Webhook valid tidak mengembalikan 409 kepada Meta hanya karena kuota pelanggan habis; event tetap diterima secara durable. Internal `BLOCKED_QUOTA`, `STALE`, `NOT_ANALYZED`, `DEFERRED_RATE_LIMIT` dan `RECONCILE_REQUIRED` diproyeksikan ke API status yang sesuai. Error response jangan bocorkan account ID tenant lain, prompt, token akses atau provider secret.

```json
{
  "error": {
    "code": "ANALYSIS_QUOTA_EXHAUSTED",
    "message": "Kuota analisis percakapan tidak mencukupi.",
    "details": {"requiredUnits": 2, "availableUnits": 1, "resetAt": "2026-12-15T00:00:00Z", "topupEligible": true},
    "requestId": "req_example"
  }
}
```

## 14. Monitoring, security dan operasional

### 14.1 Metrics dan observability

- `analysis_jobs_total{feature,status}`, queue depth, queue age p50/p95, webhook ACK p95, analysis freshness p50/p95, provider latency dan retry rate.
- `ai_attempts_total{model,feature,status}`, actual/reserved token, estimated vs actual cost per feature, unknown cost dan metadata coverage. Hindari label lead ID/nomor telepon/high-cardinality tenant pada metrics global; breakdown per tenant melalui DB ber-ACL.
- `quota_denied_total{resource}`, reservation leak, overshoot exception, duplicate event, negative balance invariant violation (harus nol), ledger reconciliation drift (harus nol).
- Worker resource: CPU, RAM, disk, DB connection pool/locks, ingress error rate, backup/restore test, provider 429. Pilot target internal dari Research 05: p95 webhook ACK <2 detik, queue lag p95 <5 menit; ini target uji, bukan SLA.
- Alert operator jika cost cap, error streak, metadata hilang, reserved units stuck, provider quota mendekati batas, atau storage hampir penuh. Dashboard memisahkan pelanggan blocked quota vs gangguan sistem.

### 14.2 Privacy dan security

Verifikasi consent dan permission Meta/WhatsApp sebelum pilot data nyata. Raw chat dan API token tidak dicatat pada log/ledger. Masking identitas sensitif sebelum AI, secret server-side, TLS, private network, DB encryption, encrypted backup dan restore drill. `usage/history` hanya mengandung metadata minimal. Batasi export dan admin access; audit perubahan harga, grant dan billing. Retention policy Research 05 masih usulan (90 hari raw chat, 180 hari metrik agregat); konfirmasi legal dan kebutuhan pelanggan, termasuk penghapusan/export. Jangan menyimpan payload webhook duplikat tanpa batas. Gunakan paid-tier data processing yang telah dievaluasi untuk produksi. Cegah prompt injection dengan isolasi instruksi dan chat, structured output, no external tool access. Tenant isolation diuji pada API, queue, DB, cache, object storage dan log. Jangan membiarkan user memilih model atau max output bebas.

## 15. Contoh simulasi penggunaan (QA reference)

| Kasus | Perhitungan | Expected behavior |
|---|---|---|
| Starter, 100 lead × 5 inbound | 400 logical requests, asumsi 1 unit/request | Consume 400; saldo 600; creative/daily unchanged. |
| Starter, 500 lead × 10 inbound | 4.500 unit jika semuanya 1 unit | Maksimal 1.000 unit dari included; sisanya pending, bukan tagihan otomatis. |
| Growth medium | 500 × 9 = 4.500 unit jika seluruh request 1 unit | Saldo 0, stop Audience baru; daily & creative masih jalan. |
| Agency 4 light clients | 4 × 100 lead × 4 request = 1.600 unit | Saldo bersama 2.400; breakdown per workspace. |
| Agency 4 medium clients | 4 × 4.500 = 18.000 unit | Included 4.000; deficit 14.000; 14 top-up Rp826.000; total subscription + top-up Rp1.275.000 (belum tax). Tidak beli otomatis. |
| Agency + 2 recurring workspace add-on (periode penuh) | 6 slots; 6.000 units; 60 creatives | Billing Rp647.000; per workspace refresh tetap 2/24 jam. |
| Lead 20 inbound, 60 context token/bubble + prompt 500 | 19 requests; input >1.500 pada langkah 17–20, output 200 | 23 units/lead, bukan 19; jika 1.500 lead = 34.500 unit. |
| Sisa 1 unit, request butuh 2 | Reserve insufficient | No Gemini call; `BLOCKED_QUOTA`. |
| 100 dashboard refresh | Read cached snapshots | 0 Audience unit; no extra daily inference. |
| Creative hash sama, ad ID berbeda | Reuse content analysis dalam workspace | 0 creative slot baru (jika konteks identik). |

## 16. Implementation backlog dan Definition of Done

Urutan berikut adalah prioritas dependency, bukan estimasi durasi pengerjaan.

| Task | Scope / output | Definition of Done |
|---|---|---|
| BE-01 — Inventory | Audit repository, existing subscription/tenant/schema, semua jalur AI, model ID dan prompt | Mapping file/route, usage path list; keputusan threshold 2 bubble dan payload context terkonfirmasi. |
| BE-02 — Entitlements | Plan versions, active subscription, membership/ACL, workspace/add-on/connection capacity | Unit test matrix; create/connect concurrently tidak melebihi capacity. |
| BE-03 — Quota ledger | Grants, reservations, allocation, consume/release, expiry, payment idempotency | DB constraint + concurrency test; saldo tidak negatif; history audit. |
| BE-04 — Metered AI gateway | Token preflight, verified input/output bounds, cost ledger, retry/circuit breaker | Semua inference memakai gateway; benchmark metadata dan cap; no PII log. |
| BE-05 — Audience worker | Durable webhook/outbox, dedup, revision, threshold, optional debounce, stale flags | No duplicate customer charge, out-of-order protection, quota block tidak menghentikan ingestion sah. |
| BE-06 — Daily worker | Per-feature cycle, idempotency, bounded aggregation, freshness | 2 logical calls/24h max per workspace; manual refresh tidak bypass. |
| BE-07 — Creative worker | Fingerprint, reserve creative slots, extraction cap, deterministic comparison | Hash reuse, new/changed quota, no unmetered comparison AI. |
| BE-08 — Rate & budget guard | HTTP limiter, worker permits, provider limit, cost budgets, kill switch | Load test, 429/Retry-After, known/unknown failure recovery, fair scheduling. |
| BE-09 — Billing lifecycle | Verified payment, renewals, trial, expiry, top-up, proration, downgrade, disputes | Idempotent grants, no unauthorized auto-charge, renewal races tested. |
| BE-10 — FE integration | Entitlement API, usage/status/history, next reset/refresh, alerts, error mapping | FE can show exact availability, shared quota and stale state; no client-side-only enforcement. |
| BE-11 — Observability & QA | Metrics, restore, reconciliation, security tests, pilot benchmark | Reconcile ledger vs DB and invoice; load/security/restore sign-off. |

### 16.1 Mandatory acceptance test matrix

| ID | Test | Expected |
|---|---|---|
| Q01 | New lead inbound pertama | Simpan chat; no AI/debit. |
| Q02 | Inbound kedua, valid success 1.000 input/200 output | Satu job, satu unit consume, temperatur/evidence persisted. |
| Q03 | Webhook Q02 diterima 10 kali | Canonical event dan revision hanya sekali; no extra AI charge. |
| Q04 | Lead inbound selanjutnya | New revision, analisis ulang jika eligible. |
| Q05 | Input 1.501, output 300 | Dua units; formula max, bukan sum. |
| Q06 | Reserve 3, actual 2 | Consume 2, release 1. |
| Q07 | Dua worker/dua workspace Agency berebut 1 unit | Tepat satu berhasil reserve, yang lain blocked. |
| Q08 | Job gagal sebelum dispatch | Release, no provider spend, no customer charge. |
| Q09 | Provider gagal setelah billable request | Cost attempt recorded; no customer consume jika tidak ada hasil valid. |
| Q10 | Timeout setelah dispatch dan worker crash | RECONCILE_REQUIRED; tidak refund/retry buta, budget masih tertahan sampai reconcile. |
| Q11 | Provider actual > reserve | Internal exception, no negative balance/no hidden charge, pause dan alert. |
| Q12 | Top-up payment event duplikat | Hanya satu grant 1.000 unit, harga server Rp59.000. |
| Q13 | Top-up expired atau subscription inactive | Tidak dapat dipakai; expired tidak menghapus histori. |
| Q14 | Renewal event duplikat, in-flight job periode lama | Satu new period grant; settle ke grant asal; tidak double count. |
| Q15 | Growth → Agency | Preview perubahan; policy upgrade tidak menghapus saldo berjalan; next renewal 4.000. |
| Q16 | Agency downgrade dengan workspace surplus | Workspace yang tidak dipilih menjadi inactive; data tidak dihapus diam-diam. |
| Q17 | Buat 5 workspace Agency tanpa add-on (parallel) | Maksimal 4 sukses; capacity check atomik. |
| Q18 | Ads/LP scheduler dijalankan 3 instance bersamaan | Maksimal 1 logical job per kind/cycle. |
| Q19 | Manual refresh berkali-kali sebelum 24 jam | No new logical generation; next eligible timestamp. |
| Q20 | Creative duplicate hash | Reuse; no new slot. |
| Q21 | Creative content berubah dan saldo 0 | Block; historical insight tetap ada, status stale. |
| Q22 | Audience saldo 0, daily/creative masih tersedia | No Audience inference; fitur lain independen. |
| Q23 | Provider 429 tetapi saldo cukup | Deferred rate limit, bukan quota exhausted; no extra debit. |
| Q24 | HTTP limiter reached | 429 + Retry-After, ledger unchanged. |
| Q25 | User org A mencoba workspace/usage org B | Denied; no data leakage; no reserve/AI call. |
| Q26 | Subscription expired saat job queued | Worker recheck, no dispatch. |
| Q27 | Revision baru saat job lama in-flight | Hasil lama tidak menimpa yang baru; latest queued, biaya customer sesuai hasil valid. |
| Q28 | Trial 14 hari, kuota penuh | 100 units, 3 creatives, 28 daily logical calls maksimum; no unbounded inference. |
| Q29 | Cost budget habis sebelum quota pelanggan | AI_BUDGET_PAUSED, no debit; alert dan read-only snapshot. |
| Q30 | Metadata missing atau output truncated/invalid | Reconcile/failed; no unsupported classification update. |

### 16.2 Release gates sebelum paid pilot

- Jalankan replay synthetic/consented fixtures minimal 30–50 percakapan per bucket pendek/medium/panjang/reopened, cek P50/P90/P95 input, output termasuk thinking, requests per lead, unit per lead, akurasi label dan kualitas insight.
- Uji full-context vs incremental/debounce menggunakan label manusia; hanya aktifkan optimasi setelah kualitas dan freshness tidak menurun material. Context compression harus mempertahankan evidence yang diperlukan.
- Uji hard bound model: request dengan payload maksimum, structured schema, output cutoff, thinking, cached usage dan provider error. Jangan aktifkan metering berbayar jika batas tidak dapat dipastikan.
- Shadow metering sebelum customer billing: hitung semua unit tanpa memotong saldo nyata; cek selisih dengan model cost, terutama Agency shared pool dan heavy user. Validasi rate/cost budgets dan invoice reconciliation.
- Load test webhook + read dashboard + daily scheduler + AI jobs bersamaan. Uji crash recovery, duplicate webhook, restore DB, tenant isolation, budget stop dan payment disputes.
- Product owner menyetujui plan, proration, add-on, expiry, recovery policy, quota UX dan margin. Harga Agency pada R05 masih kandidat pilot; tidak dipublikasikan sebagai harga final oleh BE.

## 17. Keputusan terbuka untuk product owner dan BE lead

1. Model ID aktual, SDK/API style, prompt version, jumlah kandidat, thinking dan output cap. Jangan mengasumsikan dua-model architecture.
2. Ambang dua bubble: inbound saja (baseline cost R05) atau gabungan inbound+outbound; apakah outbound/edits/media memicu analisis tersendiri.
3. Full history atau incremental; batas context dan fallback jika conversation panjang. Set max units per job dan input cap hanya setelah benchmark; jangan gunakan biaya tak terbatas.
4. Apakah 2 bounded daily calls cukup untuk agregasi seluruh campaign + LP. Jika granularitas perlu ditambah, revisi kuota/cost model sebelum expose fitur.
5. Narasi AI comparison on-demand, video/OCR berat, report export, role/seat limit dan nomor WABA per koneksi belum punya budget/entitlement final. Jangan memberi akses unlimited hanya karena tiga pillars tersedia.
6. Persetujuan lifecycle usulan: prorata grant, consumption order, top-up expiry 30 hari, trial approval, backlog recovery, grace period dan retention. Semuanya harus tampil di pricing terms.
7. Angka RPM, concurrency dan hard spend cap berdasarkan hasil deployment AWS dan quota AI Studio aktual. Tidak ada kapasitas server atau provider tier yang diklaim sudah diuji.

## 18. Referensi

**Sumber internal utama (diperiksa untuk dokumen ini):**

- `FunnelLens_Master_Business_Research_01-05_Nov2026.docx` — Research 05.4 (trigger, token, AWS), 05.5 (workload), 05.6 (unit metering), 05.7 (subscription lifecycle dan trial), 05.8 (pricing/package table), 05.9 (cost dan stress test), 05.11 (revenue architecture). Harga dan quota berasal dari tabel Research 05.8, bukan ditetapkan ulang dalam spesifikasi ini.
- Konteks langsung product owner: AWS belum deployed, Bun/Elysia, analisis metrik/LP setiap 24 jam, lead minimum dua bubble dan re-analysis pada chat baru dari lead, chat input berupa string text. Pilot tim tiga orang; tidak mengubah aturan akses berdasarkan biaya tenaga kerja.

**Referensi teknis vendor (cek versi SDK/runtime ketika implementasi):**

- Elysia lifecycle dan route validation: https://elysiajs.com/essential/life-cycle
- Gemini token counting dan usage: https://ai.google.dev/gemini-api/docs/tokens
- Gemini thinking configuration: https://ai.google.dev/gemini-api/docs/thinking
- Gemini provider rate limits: https://ai.google.dev/gemini-api/docs/rate-limits
- Gemini API pricing: https://ai.google.dev/gemini-api/docs/pricing

---

**Ringkasan untuk BE developer:** implementasikan entitlement terlebih dahulu, lalu quota ledger transaksional dan metered AI gateway. Seluruh inference harus melewati gateway; quota bulanan tidak boleh diakali oleh endpoint manual, scheduler, retry atau shared workspace. Jaga ingestion tetap durable meskipun inference tertunda. Default pilot adalah hard quota + prepaid top-up, bukan unlimited AI dan bukan automatic overage.
