// "Stok ve fiyat" ekranının verisi: iki mağazanın ilanları + elle yapılan eşleştirmeler.
//
// Kaynak channel_products snapshot'ı (Trendyol + Hepsiburada). Eşleştirme iki ilanı
// doğrudan bağlar (0298 marketplace_links); stüdyo kataloğu işin içinde değildir ve
// eşleştirmek MAĞAZALARA HİÇBİR ŞEY YAZMAZ. Bu dosyada mağazaya yazan bir yol yoktur:
// "yenile" yalnız okur. Stok ve fiyat gönderme marketplace-updates.service.ts'tedir.

import { pool } from "../db/connection.js";
import { AppError, ValidationError } from "./errors.js";
import { isHepsiburadaConfigured } from "./hepsiburada/client.js";
import { fillHepsiburadaPhotos } from "./hepsiburada/listing-photos.service.js";
import { syncHepsiburadaListings } from "./hepsiburada/listing-sync.service.js";
import { listUpdates, settleLateUpdates, type StoreChannel, type StoreUpdate } from "./marketplace-updates.service.js";
import { getSettings } from "./settings.service.js";
import { guardedProductSync } from "./site-refresh.service.js";
import { isTrendyolConfigured } from "./trendyol/client.js";
import { MarketplaceSyncDisabledError } from "./trendyol/orders.service.js";
import type { VariantType } from "./trendyol/channel-sync.service.js";

export type { StoreChannel };
const CHANNELS: readonly StoreChannel[] = ["trendyol", "hepsiburada"];

export class MarketplaceLinkConflictError extends AppError {
  constructor(message = "Bu ilan zaten başka bir ilanla eşleşmiş. Listeyi yenileyip tekrar bak.") {
    super("MARKETPLACE_LINK_CONFLICT", message, 409);
  }
}

export class MarketplaceListingNotFoundError extends AppError {
  constructor(message = "İlan bulunamadı. Listeyi yenileyip tekrar dene.") {
    super("MARKETPLACE_LISTING_NOT_FOUND", message, 404);
  }
}

export type StoreListing = {
  channel: StoreChannel;
  id: string;
  /** Aynı ürünün seçeneklerini birleştiren anahtar (model kodu / varyant grubu). */
  group: string;
  title: string | null;
  variant: string | null;
  variantType: VariantType | null;
  stockCode: string | null;
  barcode: string | null;
  stock: number;
  price: number | null;
  /** Stoğu olsa da mağazada satışta değil (kapatılmış ya da kilitli). */
  closed: boolean;
  locked: boolean;
  lockReason: string | null;
  /** Mağazanın bu ilanda şu an kapattığı yönler (yalnız Hepsiburada bildirir). */
  noPriceIncrease: boolean;
  noPriceDecrease: boolean;
  noStockDecrease: boolean;
  imageUrl: string | null;
  url: string | null;
};

export type StoreLink = { id: string; trendyolId: string; hepsiburadaId: string };
export type StoreSingle = { channel: StoreChannel; id: string };

export type MarketplaceProducts = {
  /** Ekrandan mağazalara yazılabilir mi (Ayarlar → Pazaryeri). */
  editable: boolean;
  stores: Record<StoreChannel, { configured: boolean; syncedAt: string | null }>;
  listings: StoreListing[];
  links: StoreLink[];
  singles: StoreSingle[];
  /** Gönderilen değişikliklerin durumu: ilan + değer başına en son gönderim. */
  updates: StoreUpdate[];
};

async function assertEnabled() {
  const settings = await getSettings();
  if (!settings.marketplaceSyncEnabled) throw new MarketplaceSyncDisabledError();
  return settings;
}

function httpsUrl(value: string | null, host: string): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && (url.hostname === host || url.hostname.endsWith(`.${host}`)) ? url.href : null;
  } catch {
    return null;
  }
}

type Row = {
  channel: StoreChannel; external_id: string; product_main_id: string | null; title: string | null;
  quantity: number | null; sale_price: string | null; on_sale: boolean | null; archived: boolean | null;
  product_url: string | null; image_url: string | null; barcode: string | null; stock_code: string | null;
  variant_name: string | null; variant_type: VariantType | null; locked: boolean | null; lock_reason: string | null;
  no_increase: boolean | null; no_decrease: boolean | null; no_stock_decrease: boolean | null;
};

function toListing(r: Row): StoreListing {
  const stock = Math.max(0, r.quantity ?? 0);
  const locked = r.locked === true;
  return {
    channel: r.channel,
    id: r.external_id,
    group: r.product_main_id || r.external_id,
    title: r.title,
    variant: r.variant_name,
    variantType: r.variant_type,
    stockCode: r.stock_code,
    barcode: r.barcode ?? (r.channel === "trendyol" ? r.external_id : null),
    stock,
    price: r.sale_price === null ? null : Number(r.sale_price),
    closed: r.archived === true || locked || (stock > 0 && r.on_sale === false),
    locked,
    lockReason: r.lock_reason,
    noPriceIncrease: r.no_increase === true,
    noPriceDecrease: r.no_decrease === true,
    noStockDecrease: r.no_stock_decrease === true,
    imageUrl: httpsUrl(r.image_url, r.channel === "trendyol" ? "dsmcdn.com" : "productimages.hepsiburada.net"),
    // HB ilan adresi vermez; "…-p-<SKU>" kalıbı baştaki addan bağımsız olarak doğru sayfaya gider.
    url: r.channel === "trendyol"
      ? httpsUrl(r.product_url, "trendyol.com")
      : `https://www.hepsiburada.com/urun-p-${encodeURIComponent(r.external_id)}`,
  };
}

/** Ekranın tamamı tek yanıtta: ilanlar, eşleştirmeler, "yalnız burada" işaretleri. */
export async function getMarketplaceProducts(): Promise<MarketplaceProducts> {
  const settings = await assertEnabled();
  // Arşivlenmiş Trendyol ilanları yalnız eşleşmişse gelir; yoksa liste eski ürünlerle dolar.
  const [rows, links, singles, synced, updates] = await Promise.all([
    pool.query<Row>(
      `SELECT cp.channel, cp.external_id, cp.product_main_id, cp.title, cp.quantity, cp.sale_price, cp.on_sale,
              cp.archived, cp.product_url, cp.image_url, cp.barcode, cp.stock_code, cp.variant_name,
              cp.variant_type, cp.locked, cp.lock_reason,
              cp.channel = 'hepsiburada' AND cp.raw->>'priceIncreaseDisabled' = 'true' AS no_increase,
              cp.channel = 'hepsiburada' AND cp.raw->>'priceDecreaseDisabled' = 'true' AS no_decrease,
              cp.channel = 'hepsiburada' AND cp.raw->>'stockDecreaseDisabled' = 'true' AS no_stock_decrease
         FROM channel_products cp
        WHERE cp.archived IS NOT TRUE
           OR EXISTS (SELECT 1 FROM marketplace_links ml
                       WHERE cp.channel = 'trendyol' AND ml.trendyol_id = cp.external_id)
        ORDER BY cp.channel DESC, cp.title NULLS LAST, cp.variant_name NULLS FIRST, cp.external_id`,
    ),
    pool.query<{ id: string; trendyol_id: string; hepsiburada_id: string }>(
      "SELECT id, trendyol_id, hepsiburada_id FROM marketplace_links ORDER BY id",
    ),
    pool.query<{ channel: StoreChannel; external_id: string }>(
      "SELECT channel, external_id FROM marketplace_singles ORDER BY channel, external_id",
    ),
    pool.query<{ channel: StoreChannel; at: Date | null }>(
      "SELECT channel, max(synced_at) AS at FROM channel_products GROUP BY channel",
    ),
    listUpdates(),
  ]);
  const at = new Map(synced.rows.map((r) => [r.channel, r.at?.toISOString() ?? null]));
  return {
    editable: settings.marketplaceEditEnabled,
    stores: {
      trendyol: { configured: isTrendyolConfigured(), syncedAt: at.get("trendyol") ?? null },
      hepsiburada: { configured: isHepsiburadaConfigured(), syncedAt: at.get("hepsiburada") ?? null },
    },
    listings: rows.rows.map(toListing),
    links: links.rows.map((l) => ({ id: l.id, trendyolId: l.trendyol_id, hepsiburadaId: l.hepsiburada_id })),
    singles: singles.rows.map((s) => ({ channel: s.channel, id: s.external_id })),
    updates,
  };
}

// ─── Mağazalardan yeniden okuma ──────────────────────────────────────────────

export type RefreshDeps = {
  trendyol?: () => Promise<unknown>;
  hepsiburada?: () => Promise<unknown>;
  isConfigured?: (channel: StoreChannel) => boolean;
};

export type RefreshResult = { failed: StoreChannel[] };

let refreshing: Promise<RefreshResult> | null = null;

/** İlanlar, ardından eksik fotoğraflar. Fotoğraf bulunamaması yenilemeyi düşürmez. */
async function readHepsiburada(): Promise<void> {
  await syncHepsiburadaListings();
  try {
    await fillHepsiburadaPhotos();
  } catch (err) {
    console.error("[stok-fiyat] Hepsiburada fotoğrafları okunamadı:", err instanceof Error ? err.message : err);
  }
}

/**
 * İki mağazayı yeniden okur (yalnız GET). Biri düşerse diğeri yine yenilenir ve düşen
 * `failed` içinde döner; onun eski listesi ekranda kalır. Aynı anda gelen istekler tek
 * okumayı paylaşır.
 */
export async function refreshMarketplaceProducts(deps: RefreshDeps = {}): Promise<RefreshResult> {
  await assertEnabled();
  refreshing ??= (async () => {
    const configured = deps.isConfigured ?? ((c) => (c === "trendyol" ? isTrendyolConfigured() : isHepsiburadaConfigured()));
    const run: Record<StoreChannel, () => Promise<unknown>> = {
      trendyol: deps.trendyol ?? (() => guardedProductSync()),
      hepsiburada: deps.hepsiburada ?? readHepsiburada,
    };
    const failed: StoreChannel[] = [];
    await Promise.all(
      CHANNELS.filter(configured).map(async (channel) => {
        try {
          await run[channel]();
        } catch (err) {
          failed.push(channel);
          console.error(`[stok-fiyat] ${channel} okunamadı:`, err instanceof Error ? err.message : err);
        }
      }),
    );
    await settleLateUpdates();
    return { failed };
  })().finally(() => {
    refreshing = null;
  });
  return refreshing;
}

// ─── Eşleştirme ──────────────────────────────────────────────────────────────

function requireId(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 200) {
    throw new ValidationError(`${label} ilanı seçilmedi.`);
  }
  return value;
}

function requireChannel(value: unknown): StoreChannel {
  if (!CHANNELS.includes(value as StoreChannel)) throw new ValidationError("Geçersiz mağaza.");
  return value as StoreChannel;
}

async function assertListing(channel: StoreChannel, id: string): Promise<void> {
  const hit = await pool.query("SELECT 1 FROM channel_products WHERE channel = $1 AND external_id = $2", [channel, id]);
  if (hit.rows.length === 0) throw new MarketplaceListingNotFoundError();
}

/** İki ilanı aynı ürün olarak bağlar. Aynı çift ikinci kez gelirse mevcut bağ döner. */
export async function linkListings(
  input: { trendyolId: unknown; hepsiburadaId: unknown },
  actorUserId: number | string | null,
): Promise<StoreLink> {
  await assertEnabled();
  const trendyolId = requireId(input.trendyolId, "Trendyol");
  const hepsiburadaId = requireId(input.hepsiburadaId, "Hepsiburada");
  await assertListing("trendyol", trendyolId);
  await assertListing("hepsiburada", hepsiburadaId);

  // Tek ifade: yarışan iki istekte UNIQUE kısıtları ikinciyi boş döndürür.
  const inserted = await pool.query<{ id: string }>(
    `WITH ins AS (
       INSERT INTO marketplace_links (trendyol_id, hepsiburada_id, created_by) VALUES ($1, $2, $3)
       ON CONFLICT DO NOTHING RETURNING id
     ), unmark AS (
       DELETE FROM marketplace_singles
        WHERE EXISTS (SELECT 1 FROM ins)
          AND ((channel = 'trendyol' AND external_id = $1) OR (channel = 'hepsiburada' AND external_id = $2))
     )
     SELECT id FROM ins`,
    [trendyolId, hepsiburadaId, actorUserId],
  );
  if (inserted.rows[0]) return { id: inserted.rows[0].id, trendyolId, hepsiburadaId };

  const same = await pool.query<{ id: string }>(
    "SELECT id FROM marketplace_links WHERE trendyol_id = $1 AND hepsiburada_id = $2",
    [trendyolId, hepsiburadaId],
  );
  if (!same.rows[0]) throw new MarketplaceLinkConflictError();
  return { id: same.rows[0].id, trendyolId, hepsiburadaId };
}

/** Eşleştirmeyi kaldırır. Zaten yoksa da başarılıdır (iki cihazdan aynı anda basılabilir). */
export async function unlinkListings(linkId: string): Promise<{ id: string }> {
  await assertEnabled();
  await pool.query("DELETE FROM marketplace_links WHERE id = $1", [linkId]);
  return { id: linkId };
}

/** "Yalnız burada satıyorum" işaretini koyar ya da kaldırır. */
export async function setSingleStore(
  input: { channel: unknown; id: unknown; single: unknown },
  actorUserId: number | string | null,
): Promise<StoreSingle & { single: boolean }> {
  await assertEnabled();
  const channel = requireChannel(input.channel);
  const id = requireId(input.id, "Mağaza");
  if (typeof input.single !== "boolean") throw new ValidationError("İşaret açık ya da kapalı olmalı.");
  if (input.single) {
    await assertListing(channel, id);
    const linked = await pool.query(
      `SELECT 1 FROM marketplace_links WHERE ${channel === "trendyol" ? "trendyol_id" : "hepsiburada_id"} = $1`,
      [id],
    );
    if (linked.rows.length > 0) throw new MarketplaceLinkConflictError("Bu ilan eşleşmiş. Önce eşleşmeyi kaldır.");
    await pool.query(
      "INSERT INTO marketplace_singles (channel, external_id, created_by) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
      [channel, id, actorUserId],
    );
  } else {
    await pool.query("DELETE FROM marketplace_singles WHERE channel = $1 AND external_id = $2", [channel, id]);
  }
  return { channel, id, single: input.single };
}
