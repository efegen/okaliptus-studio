// Hepsiburada ilan fotoğrafları (SALT-OKUMA).
//
// HB ne ilan listesinde ne katalogda fotoğraf adresi verir (katalogda yalnız dosya adı
// var). Adres yalnız sipariş satırlarında gelir (productImageUrlFormat). Bu yüzden
// fotoğrafı bilinmeyen ilanların geçmiş bir siparişi muhasebe kayıtlarından bulunur ve
// adres oradan alınır. Hiç satılmamış ilanın fotoğrafı boş kalır.
//
// Bulunan adres channel_products.image_url'de durur, ilan senkronu ona dokunmaz.
// Siparişten yalnız SKU ve fotoğraf adresi okunur; müşteri bilgisi saklanmaz.

import { pool } from "../../db/connection.js";
import { getFinanceTransactions, getOrderDetail } from "./client.js";

const DAY = 86_400_000;
const WINDOWS = 12; // geriye doğru ~1 yıl
const WINDOW_DAYS = 29; // HB en fazla 1 aylık aralık kabul eder
const PAGE_SIZE = 100;
const MAX_PAGES = 20;
const PARALLEL = 4;
const RETRY_MS = 12 * 60 * 60 * 1000;

type Sale = { sku?: string; orderNumber?: string };
type OrderLine = { sku?: string; productImageUrlFormat?: string };

export type ListingPhotoDeps = {
  // Test/izolasyon için enjekte edilebilir. Varsayılan: gerçek HB client (yalnız GET).
  fetchSales?: (p: { from: string; to: string; offset: number; limit: number }) => Promise<Sale[]>;
  fetchOrderLines?: (orderNumber: string) => Promise<OrderLine[]>;
  now?: () => number;
};

export type ListingPhotoResult = { missing: number; found: number; skipped: boolean };

let lastLookupAt = 0;
export function resetListingPhotoLookup(): void {
  lastLookupAt = 0;
}

/** "https://productimages.hepsiburada.net/s/777/{size}/1.jpg" → 500'lük adres; başka her şey null. */
export function hepsiburadaPhotoUrl(format: string | null | undefined): string | null {
  if (!format) return null;
  try {
    const url = new URL(format.replace("{size}", "500"));
    return url.protocol === "https:" && url.hostname === "productimages.hepsiburada.net" ? url.href : null;
  } catch {
    return null;
  }
}

/** İşleri sırayla en fazla PARALLEL kolda çalıştırır; düşen iş ötekileri durdurmaz. */
async function inParallel<T>(items: T[], work: (item: T) => Promise<void>): Promise<number> {
  const queue = [...items];
  let failed = 0;
  await Promise.all(
    Array.from({ length: PARALLEL }, async () => {
      for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
        try {
          await work(item);
        } catch (err) {
          failed += 1;
          console.error("[hb-photos] okunamadı:", err instanceof Error ? err.message : err);
        }
      }
    }),
  );
  return failed;
}

/** Fotoğrafı bilinmeyen HB ilanlarını geçmiş siparişlerden tamamlar (12 saatte en fazla bir kez). */
export async function fillHepsiburadaPhotos(deps: ListingPhotoDeps = {}): Promise<ListingPhotoResult> {
  const now = (deps.now ?? Date.now)();
  const rows = await pool.query<{ external_id: string }>(
    "SELECT external_id FROM channel_products WHERE channel = 'hepsiburada' AND image_url IS NULL",
  );
  const missing = new Set(rows.rows.map((r) => r.external_id));
  if (missing.size === 0) return { missing: 0, found: 0, skipped: false };
  if (now - lastLookupAt < RETRY_MS) return { missing: missing.size, found: 0, skipped: true };

  const fetchSales = deps.fetchSales ?? (async (p) => (await getFinanceTransactions({
    recordDateStart: p.from, recordDateEnd: p.to, offset: p.offset, limit: p.limit, transactionTypes: "Payment",
  })).data.items ?? []);
  const fetchOrderLines = deps.fetchOrderLines ?? (async (n) => (await getOrderDetail(n)).data?.items ?? []);

  // SKU → en yeni pencerede görülen siparişi
  const orderOf = new Map<string, { order: string; window: number }>();
  const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const failed = await inParallel(Array.from({ length: WINDOWS }, (_, i) => i), async (i) => {
    const to = day(now - i * WINDOW_DAYS * DAY);
    const from = day(now - (i + 1) * WINDOW_DAYS * DAY);
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const sales = await fetchSales({ from, to, offset: page * PAGE_SIZE, limit: PAGE_SIZE });
      for (const s of sales) {
        if (!s.sku || !s.orderNumber || !missing.has(s.sku)) continue;
        const known = orderOf.get(s.sku);
        if (!known || i < known.window) orderOf.set(s.sku, { order: s.orderNumber, window: i });
      }
      if (sales.length < PAGE_SIZE) break;
    }
  });

  let found = 0;
  await inParallel([...new Set([...orderOf.values()].map((o) => o.order))], async (order) => {
    for (const line of await fetchOrderLines(order)) {
      const url = hepsiburadaPhotoUrl(line.productImageUrlFormat);
      if (!url || !line.sku || !missing.delete(line.sku)) continue;
      const saved = await pool.query(
        "UPDATE channel_products SET image_url = $2 WHERE channel = 'hepsiburada' AND external_id = $1 AND image_url IS NULL",
        [line.sku, url],
      );
      found += saved.rowCount ?? 0;
    }
  });
  // Tek bir siparişin okunamaması aramayı her yenilemede baştan başlatmasın.
  if (failed === 0) lastLookupAt = now;
  return { missing: missing.size, found, skipped: false };
}
