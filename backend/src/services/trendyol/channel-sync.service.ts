// v1.6 — Trendyol ürün snapshot senkronu (read-only).
//
// "Senkronize et" butonu bunu çağırır: TÜM onaylı ürünleri sayfa sayfa çeker,
// variants[] düzleştirir ve channel_products tablosuna upsert eder; bu senkronda
// görülmeyen eski trendyol satırları temizlenir (snapshot güncel kalsın).
//
// Manuel tetikleme; poller/cron YOK. marketplace_sync_enabled arkasında.
// Hiçbir yazma isteği Trendyol'a gitmez (yalnız GET).

import { pool } from "../../db/connection.js";
import { getSettings } from "../settings.service.js";
import { MarketplaceSyncDisabledError } from "./orders.service.js";
import {
  getApprovedProducts as defaultGetApprovedProducts,
  type GetApprovedProductsParams,
  type TrendyolAttribute,
  type TrendyolProductsResponse,
} from "./client.js";

const PAGE_SIZE = 100; // Trendyol approved-products üst sınırı 100
const MAX_PAGES = 200; // güvenlik tavanı (100×200 = 20k varyant)

type FlatVariant = {
  externalId: string;
  productMainId: string | null;
  title: string | null;
  brand: string | null;
  stockCode: string | null;
  variantName: string | null;
  variantType: VariantType | null;
  locked: boolean | null;
  lockReason: string | null;
  quantity: number | null;
  listPrice: number | null;
  salePrice: number | null;
  onSale: boolean | null;
  archived: boolean | null;
  productUrl: string | null;
  imageUrl: string | null;
  raw: unknown;
};

// Marka düz metin ya da { name } olarak gelebilir; boşsa null.
function brandName(brand: unknown): string | null {
  const name = typeof brand === "string" ? brand : (brand as { name?: unknown } | null)?.name;
  return typeof name === "string" && name.trim().length > 0 ? name.trim().slice(0, 120) : null;
}

export type VariantType = "renk" | "koku" | "boy" | "secenek";

const clean = (v: unknown, max: number): string | null =>
  typeof v === "string" && v.trim().length > 0 ? v.trim().replace(/\s+/g, " ").slice(0, max) : null;

function attribute(list: TrendyolAttribute[] | undefined, names: string[]): string | null {
  for (const name of names) {
    const hit = (list ?? []).find((a) => a.attributeName?.trim().toLocaleLowerCase("tr-TR") === name);
    const value = clean(hit?.attributeValue, 80);
    if (value) return value;
  }
  return null;
}

/**
 * Seçeneğin adı ve türü. Trendyol'da renk ürün düzeyinde ("Renk", yoksa "Web Color"),
 * beden/boyut varyant düzeyinde durur; ikisi de varsa birlikte yazılır ("Siyah, M").
 */
export function trendyolVariantLabel(
  productAttributes: TrendyolAttribute[] | undefined,
  variantAttributes: TrendyolAttribute[] | undefined,
): { name: string | null; type: VariantType | null } {
  const both = [...(variantAttributes ?? []), ...(productAttributes ?? [])];
  const scent = attribute(both, ["koku"]);
  const color = attribute(both, ["renk", "web color"]);
  const size = attribute(variantAttributes, ["beden", "boyut/ebat", "boyut", "ebat", "hacim"]);
  const realSize = size && !["tek ebat", "tek beden", "standart", "standard"].includes(size.toLocaleLowerCase("tr-TR")) ? size : null;
  const parts = [scent ?? color, realSize].filter((x): x is string => !!x);
  if (parts.length === 0) return { name: null, type: null };
  return { name: parts.join(", "), type: scent ? "koku" : color ? "renk" : "boy" };
}

function flatten(response: TrendyolProductsResponse): FlatVariant[] {
  const out: FlatVariant[] = [];
  for (const product of response.content ?? []) {
    const imageUrl = product.images?.[0]?.url ?? null;
    const brand = brandName(product.brand);
    for (const v of product.variants ?? []) {
      const barcode = v.barcode ? String(v.barcode) : "";
      if (!barcode) continue;
      const label = trendyolVariantLabel(product.attributes, v.attributes);
      out.push({
        externalId: barcode,
        productMainId: product.productMainId ?? null,
        title: product.title ?? null,
        brand,
        stockCode: clean(v.stockCode, 200),
        variantName: label.name,
        variantType: label.type,
        locked: typeof v.locked === "boolean" ? v.locked : null,
        lockReason: clean(v.lockReason, 300),
        quantity: typeof v.stock?.quantity === "number" ? v.stock.quantity : null,
        listPrice: typeof v.price?.listPrice === "number" ? v.price.listPrice : null,
        // salePrice bazı ilanlarda boş gelir; Trendyol o durumda fiyatı
        // priceSeenByCustomer altında döndürür. Adopt (yeni iç ürün) bu fiyatı
        // şart koştuğu için fallback'i burada da yakala.
        salePrice:
          typeof v.price?.salePrice === "number"
            ? v.price.salePrice
            : typeof v.price?.priceSeenByCustomer === "number"
              ? v.price.priceSeenByCustomer
              : null,
        onSale: typeof v.onSale === "boolean" ? v.onSale : null,
        archived: typeof v.archived === "boolean" ? v.archived : null,
        productUrl: v.productUrl ?? null,
        imageUrl,
        raw: v,
      });
    }
  }
  return out;
}

export type SyncResult = {
  synced: number;
  pages: number;
  pruned: number;
};

export type SyncDeps = {
  // Test/izolasyon için enjekte edilebilir sayfa çekici.
  fetchPage?: (params: GetApprovedProductsParams) => Promise<TrendyolProductsResponse>;
};

export async function syncTrendyolProducts(deps: SyncDeps = {}): Promise<SyncResult> {
  const settings = await getSettings();
  if (!settings.marketplaceSyncEnabled) {
    throw new MarketplaceSyncDisabledError();
  }

  const fetchPage = deps.fetchPage ?? defaultGetApprovedProducts;

  // Tüm sayfaları çek + düzleştir.
  const all: FlatVariant[] = [];
  let page = 0;
  let pages = 0;
  while (page < MAX_PAGES) {
    const resp = await fetchPage({ page, size: PAGE_SIZE });
    pages += 1;
    all.push(...flatten(resp));
    const totalPages = resp.totalPages ?? 1;
    page += 1;
    if (page >= totalPages || (resp.content ?? []).length === 0) break;
  }

  // Aynı senkronda dublike barkod gelebilir; son görüleni tut.
  const byBarcode = new Map<string, FlatVariant>();
  for (const v of all) byBarcode.set(v.externalId, v);
  const rows = [...byBarcode.values()];

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    for (const r of rows) {
      await client.query(
        `INSERT INTO channel_products
           (channel, external_id, product_main_id, title, brand, quantity,
            list_price, sale_price, on_sale, archived, product_url, image_url, raw, synced_at,
            barcode, stock_code, variant_name, variant_type, locked, lock_reason)
         VALUES ('trendyol', $1, $2, $3, $12, $4, $5, $6, $7, $8, $9, $10, $11, now(),
                 $1, $13, $14, $15, $16, $17)
         ON CONFLICT (channel, external_id) DO UPDATE SET
           product_main_id = EXCLUDED.product_main_id,
           title           = EXCLUDED.title,
           brand           = EXCLUDED.brand,
           quantity        = EXCLUDED.quantity,
           list_price      = EXCLUDED.list_price,
           sale_price      = EXCLUDED.sale_price,
           on_sale         = EXCLUDED.on_sale,
           archived        = EXCLUDED.archived,
           product_url     = EXCLUDED.product_url,
           image_url       = EXCLUDED.image_url,
           raw             = EXCLUDED.raw,
           barcode         = EXCLUDED.barcode,
           stock_code      = EXCLUDED.stock_code,
           variant_name    = EXCLUDED.variant_name,
           variant_type    = EXCLUDED.variant_type,
           locked          = EXCLUDED.locked,
           lock_reason     = EXCLUDED.lock_reason,
           synced_at       = now()`,
        [
          r.externalId, r.productMainId, r.title, r.quantity,
          r.listPrice, r.salePrice, r.onSale, r.archived, r.productUrl, r.imageUrl,
          JSON.stringify(r.raw), r.brand,
          r.stockCode, r.variantName, r.variantType, r.locked, r.lockReason,
        ],
      );
    }

    // Bu senkronda görülmeyen eski trendyol satırlarını temizle (snapshot güncel).
    const seen = rows.map(r => r.externalId);
    const prune = await client.query(
      `DELETE FROM channel_products
        WHERE channel = 'trendyol'
          AND NOT (external_id = ANY($1::text[]))`,
      [seen.length > 0 ? seen : [""]],
    );

    await client.query("COMMIT");
    return { synced: rows.length, pages, pruned: prune.rowCount ?? 0 };
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { /* yut */ }
    throw error;
  } finally {
    client.release();
  }
}
