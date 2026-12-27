// Hepsiburada ilan snapshot'ı (SALT-OKUMA) — "Stok ve fiyat" ekranı için.
//
// Trendyol'daki syncTrendyolProducts'ın HB eşi: satıcının bütün ilanları okunur,
// channel_products'a (channel = 'hepsiburada', external_id = hepsiburadaSku) yazılır.
// HB'ye hiçbir yazma isteği gitmez.
//
// İki kaynak birleşir:
//   - ilanlar (getListings): stok, fiyat, satışta mı, kilit. Listenin kendisi budur.
//   - katalog (getMerchantProducts): ad, barkod, renk. Başka markanın ürününe açılmış
//     ilanlar katalogda yoktur; adları boş kalır. Katalog okunamazsa ilanlar yine
//     yazılır ve bilinen adlar korunur.
//
// Koruma: bizde ilan varken HB boş liste dönerse hiçbir şey yazılmaz; liste eksik
// geldiyse (toplam > okunan) eskiler silinmez.

import { pool } from "../../db/connection.js";
import { getSettings } from "../settings.service.js";
import { rollbackQuietly } from "../shared.js";
import type { VariantType } from "../trendyol/channel-sync.service.js";
import { MarketplaceSyncDisabledError } from "../trendyol/orders.service.js";
import {
  getListings,
  getMerchantProducts,
  type HepsiburadaCatalogProduct,
  type HepsiburadaListing,
  type HepsiburadaListingsResponse,
} from "./client.js";

const PAGE_SIZE = 100;
const MAX_PAGES = 100; // güvenlik tavanı

export class EmptyHepsiburadaListError extends Error {
  constructor() {
    super("Hepsiburada boş ilan listesi döndü; mevcut liste korundu.");
  }
}

type CatalogPage = { totalPages?: number; last?: boolean; data?: HepsiburadaCatalogProduct[] };

export type HbListingSyncDeps = {
  // Test/izolasyon için enjekte edilebilir. Varsayılan: gerçek HB client (yalnız GET).
  fetchListings?: (p: { offset: number; limit: number }) => Promise<HepsiburadaListingsResponse>;
  fetchCatalog?: (p: { page: number; size: number }) => Promise<CatalogPage>;
};

export type HbListingSyncResult = { synced: number; pruned: number; catalogError: string | null };

// HB seçenek alanının adı kategoriye göre değişir ("renk_variant_property",
// "ebatlar_variant_property", "00001STC"…). Değeri anlamsız olanlar atlanır.
const JUNK_VALUES = new Set(["renk", "beden", "ebat", "seçenek", "tek ebat", "tek beden", "standart"]);

export function hepsiburadaVariantLabel(
  attributes: HepsiburadaCatalogProduct["variantTypeAttributes"],
): { name: string | null; type: VariantType | null } {
  const found = (attributes ?? [])
    .map((a) => {
      const key = (a.name ?? "").toLowerCase();
      const value = (a.value ?? "").trim().replace(/\s+/g, " ").slice(0, 80);
      const type: VariantType = key.startsWith("renk")
        ? "renk"
        : key.startsWith("koku")
          ? "koku"
          : key.startsWith("secenek")
            ? "secenek"
            : "boy";
      return { value, type };
    })
    .filter((a) => a.value && !JUNK_VALUES.has(a.value.toLocaleLowerCase("tr-TR")));
  if (found.length === 0) return { name: null, type: null };
  const order: VariantType[] = ["koku", "renk", "boy", "secenek"];
  found.sort((a, b) => order.indexOf(a.type) - order.indexOf(b.type));
  return { name: found.map((a) => a.value).join(", "), type: found[0]!.type };
}

function reasonText(l: HepsiburadaListing): string | null {
  const all = [...(l.lockReasons ?? []), ...(l.freezeReasons ?? [])]
    .map((r) => (typeof r === "string" ? r : r && typeof r === "object" ? JSON.stringify(r) : ""))
    .filter(Boolean);
  return all.length > 0 ? all.join(", ").slice(0, 300) : null;
}

async function readListings(deps: HbListingSyncDeps): Promise<{ rows: HepsiburadaListing[]; complete: boolean }> {
  const fetchPage = deps.fetchListings ?? (async (p) => (await getListings(p)).data);
  const bySku = new Map<string, HepsiburadaListing>();
  let total = 0;
  for (let i = 0; i < MAX_PAGES; i += 1) {
    const offset = i * PAGE_SIZE;
    const res = await fetchPage({ offset, limit: PAGE_SIZE });
    const rows = res?.listings ?? [];
    total = res?.totalCount ?? total;
    for (const l of rows) if (l.hepsiburadaSku) bySku.set(l.hepsiburadaSku, l);
    if (rows.length === 0 || offset + rows.length >= total) break;
  }
  return { rows: [...bySku.values()], complete: bySku.size >= total };
}

async function readCatalog(deps: HbListingSyncDeps): Promise<Map<string, HepsiburadaCatalogProduct>> {
  const fetchPage = deps.fetchCatalog ?? (async (p) => (await getMerchantProducts(p)).data);
  const bySku = new Map<string, HepsiburadaCatalogProduct>();
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const res = await fetchPage({ page, size: PAGE_SIZE });
    const rows = res?.data ?? [];
    for (const p of rows) if (p.hbSku) bySku.set(p.hbSku, p);
    if (rows.length === 0 || res?.last === true || page + 1 >= (res?.totalPages ?? 1)) break;
  }
  return bySku;
}

export async function syncHepsiburadaListings(deps: HbListingSyncDeps = {}): Promise<HbListingSyncResult> {
  const settings = await getSettings();
  if (!settings.marketplaceSyncEnabled) throw new MarketplaceSyncDisabledError();

  const { rows, complete } = await readListings(deps);
  if (rows.length === 0) {
    const existing = await pool.query("SELECT 1 FROM channel_products WHERE channel = 'hepsiburada' LIMIT 1");
    if (existing.rows.length > 0) throw new EmptyHepsiburadaListError();
  }

  let catalog: Map<string, HepsiburadaCatalogProduct> | null = null;
  let catalogError: string | null = null;
  try {
    catalog = await readCatalog(deps);
  } catch (err) {
    catalogError = err instanceof Error ? err.message : String(err);
    console.error("[hb-listings] katalog okunamadı, bilinen adlar korunuyor:", catalogError);
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const l of rows) {
      const sku = l.hepsiburadaSku!;
      const p = catalog?.get(sku);
      const label = hepsiburadaVariantLabel(p?.variantTypeAttributes);
      await client.query(
        `INSERT INTO channel_products
           (channel, external_id, product_main_id, title, brand, quantity, list_price, sale_price,
            on_sale, archived, raw, synced_at, barcode, stock_code, variant_name, variant_type, locked, lock_reason)
         VALUES ('hepsiburada', $1, $2, $3, $4, $5, NULL, $6, $7, false, $8, now(), $9, $10, $11, $12, $13, $14)
         ON CONFLICT (channel, external_id) DO UPDATE SET
           product_main_id = COALESCE(EXCLUDED.product_main_id, channel_products.product_main_id),
           title        = COALESCE(EXCLUDED.title, channel_products.title),
           brand        = COALESCE(EXCLUDED.brand, channel_products.brand),
           quantity     = EXCLUDED.quantity,
           sale_price   = EXCLUDED.sale_price,
           on_sale      = EXCLUDED.on_sale,
           raw          = EXCLUDED.raw,
           synced_at    = now(),
           barcode      = COALESCE(EXCLUDED.barcode, channel_products.barcode),
           stock_code   = EXCLUDED.stock_code,
           variant_name = COALESCE(EXCLUDED.variant_name, channel_products.variant_name),
           variant_type = COALESCE(EXCLUDED.variant_type, channel_products.variant_type),
           locked       = EXCLUDED.locked,
           lock_reason  = EXCLUDED.lock_reason`,
        [
          sku,
          p?.variantGroupId || l.variantGroupId || null,
          p?.productName?.trim().replace(/\s+/g, " ") || null,
          p?.brand?.trim() || null,
          typeof l.availableStock === "number" ? Math.max(0, Math.trunc(l.availableStock)) : null,
          typeof l.price === "number" ? l.price : null,
          typeof l.isSalable === "boolean" ? l.isSalable : null,
          JSON.stringify(l),
          p?.barcode?.trim() || null,
          l.merchantSku?.trim() || null,
          label.name,
          label.type,
          l.isLocked === true || l.isFrozen === true || l.isSuspended === true,
          reasonText(l),
        ],
      );
    }

    let pruned = 0;
    if (complete && rows.length > 0) {
      const res = await client.query(
        "DELETE FROM channel_products WHERE channel = 'hepsiburada' AND NOT (external_id = ANY($1::text[]))",
        [rows.map((l) => l.hepsiburadaSku!)],
      );
      pruned = res.rowCount ?? 0;
    }
    await client.query("COMMIT");
    return { synced: rows.length, pruned, catalogError };
  } catch (error) {
    await rollbackQuietly(client);
    throw error;
  } finally {
    client.release();
  }
}
