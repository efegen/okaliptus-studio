// Stok ve fiyat ekranının iki mağazayla konuştuğu TEK yer: anlık değeri oku, değişikliği
// gönder, sonucu sor. İki mağazanın farklı yanıtları burada ortak biçime çevrilir;
// kurallar ve takip marketplace-updates.service.ts'tedir.
//
// CANLI YAZMA yalnız `send` içinde. Testler bu arayüzün sahtesini verir.

import { getListings, getUploadResult, uploadPrice, uploadStock, HepsiburadaApiError, type HepsiburadaListing } from "./hepsiburada/client.js";
import { getBatchRequestResult, getLiveListing, updatePrice, updateStock, TrendyolApiError } from "./trendyol/client.js";

export type UpdateKind = "stock" | "price";

/** Mağazanın bir ilan için o anda söylediği. */
export type LiveListing = {
  stock: number;
  price: number | null;
  /** Yalnız Trendyol: üstü çizili fiyat. */
  listPrice?: number | null;
  locked?: boolean;
  /** Yalnız Hepsiburada: mağazanın kapattığı yönler. */
  noPriceIncrease?: boolean;
  noPriceDecrease?: boolean;
  noStockDecrease?: boolean;
  raw?: unknown;
};

export type SendRow = { id: string; value: number; listPrice?: number | null };
export type ItemResult = { verdict: "accepted" | "rejected" | "pending"; reason: string | null };

export type StoreIo = {
  read: (ids: string[]) => Promise<Map<string, LiveListing>>;
  /** Yükleme numarasını döner. Mağaza isteği reddederse StoreRejectedError fırlatır. */
  send: (kind: UpdateKind, rows: SendRow[]) => Promise<string | null>;
  result: (kind: UpdateKind, batchId: string, ids: string[]) => Promise<Map<string, ItemResult>>;
};

/** Mağaza isteği açıkça geri çevirdi: hiçbir şey uygulanmadı. (Zaman aşımı bu DEĞİLDİR.) */
export class StoreRejectedError extends Error {}

const money = (n: number) => `₺${n.toLocaleString("tr-TR", { minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 })}`;
const clip = (s: string) => s.trim().replace(/\s+/g, " ").slice(0, 300);

// Hata gövdesindeki ("… (HTTP 400). {json}") okunabilir cümle.
function upstreamText(message: string): string | null {
  const start = message.indexOf("{");
  if (start === -1) return null;
  try {
    const body = JSON.parse(message.slice(start)) as Record<string, unknown>;
    const first = Array.isArray(body.errors) ? body.errors[0] : null;
    const text = typeof first === "string" ? first : (first as { message?: unknown } | null)?.message ?? body.message ?? body.title;
    return typeof text === "string" && text.trim() ? clip(text) : null;
  } catch {
    return null;
  }
}

function rethrowSend(err: unknown, store: string): never {
  const status = err instanceof TrendyolApiError || err instanceof HepsiburadaApiError ? err.upstreamStatus : 0;
  if (status >= 400 && status < 500 && status !== 408) {
    const text = upstreamText((err as Error).message);
    if (text && /ayn[ıi] iste[ğg]i/i.test(text)) {
      throw new StoreRejectedError(`${store} aynı değişikliği 15 dakika içinde ikinci kez kabul etmiyor. Biraz sonra tekrar dene.`);
    }
    if (status === 429) throw new StoreRejectedError(`${store} çok sık istek geldiğini söylüyor. Biraz sonra tekrar dene.`);
    throw new StoreRejectedError(text ?? `${store} isteği kabul etmedi (${status}).`);
  }
  throw err; // zaman aşımı / 5xx: ulaşıp ulaşmadığı belirsiz
}

async function inBatches<T>(items: T[], size: number, work: (item: T) => Promise<void>): Promise<void> {
  for (let i = 0; i < items.length; i += size) await Promise.all(items.slice(i, i + size).map(work));
}

// ─── Trendyol ────────────────────────────────────────────────────────────────

type TrendyolResultItem = { requestItem?: { barcode?: string }; status?: string; failureReasons?: unknown[] };

function trendyolReason(item: TrendyolResultItem): string {
  const texts = (item.failureReasons ?? [])
    .map((r) => (typeof r === "string" ? r : ((r as { message?: unknown } | null)?.message ?? "")))
    .filter((t): t is string => typeof t === "string" && t.trim().length > 0);
  return texts.length > 0 ? clip(texts.join(" ")) : "Trendyol neden yazmadı.";
}

/**
 * Stok/fiyat gönderimlerinde Trendyol üst düzey `status` DÖNDÜRMEZ; sonuç kalem kalem okunur.
 * Açıkça SUCCESS olmayan ve hata da olmayan her şey "sürüyor" sayılır.
 */
export function readTrendyolResult(batch: { items?: TrendyolResultItem[] }, ids: string[]): Map<string, ItemResult> {
  const byBarcode = new Map((batch.items ?? []).map((i) => [String(i.requestItem?.barcode ?? ""), i]));
  return new Map(ids.map((id): [string, ItemResult] => {
    const item = byBarcode.get(id);
    const status = (item?.status ?? "").toUpperCase();
    if (status === "SUCCESS") return [id, { verdict: "accepted", reason: null }];
    if (item && (/FAIL|ERROR|INVALID|REJECT/.test(status) || (item.failureReasons ?? []).length > 0)) {
      return [id, { verdict: "rejected", reason: trendyolReason(item) }];
    }
    return [id, { verdict: "pending", reason: null }];
  }));
}

export const trendyolIo: StoreIo = {
  async read(ids) {
    const out = new Map<string, LiveListing>();
    await inBatches(ids, 5, async (id) => {
      const l = await getLiveListing(id);
      if (!l || typeof l.quantity !== "number") return;
      out.set(id, {
        stock: Math.max(0, Math.trunc(l.quantity)),
        price: typeof l.salePrice === "number" ? l.salePrice : null,
        listPrice: typeof l.listPrice === "number" ? l.listPrice : null,
      });
    });
    return out;
  },
  async send(kind, rows) {
    try {
      const res = kind === "stock"
        ? await updateStock(rows.map((r) => ({ barcode: r.id, quantity: r.value })))
        // Üstü çizili fiyata dokunulmaz; yeni fiyat onu aşarsa eşitlenir (TY daha düşüğünü kabul etmez).
        : await updatePrice(rows.map((r) => ({ barcode: r.id, salePrice: r.value, listPrice: Math.max(r.listPrice ?? 0, r.value) })));
      return res.batchRequestId ? String(res.batchRequestId) : null;
    } catch (err) {
      return rethrowSend(err, "Trendyol");
    }
  },
  async result(_kind, batchId, ids) {
    return readTrendyolResult((await getBatchRequestResult(batchId)) as { items?: TrendyolResultItem[] }, ids);
  },
};

// ─── Hepsiburada ─────────────────────────────────────────────────────────────

const HB_REASONS: Record<string, string> = {
  DiscountedListingPriceIncrease: "İlan indirimdeyken fiyatı artırılamıyor.",
  DiscountedListingStockDecrease: "İlan indirimdeyken stoğu azaltılamıyor.",
  ListingFrozen: "İlan kilitli, güncellenemiyor.",
  ListingNotFound: "İlan Hepsiburada’da bulunamadı.",
  ListingDeletedRecently: "İlan Hepsiburada’da silinmiş.",
  OutOfPriceRange: "Fiyat, Hepsiburada’nın izin verdiği aralığın dışında.",
  InvalidPrice: "Hepsiburada fiyatı geçersiz saydı.",
  InvalidAvailableStock: "Hepsiburada adedi geçersiz saydı.",
  restrictedProductBrand: "Bu markada satış kısıtı var.",
};

export function hepsiburadaLive(l: HepsiburadaListing): LiveListing {
  return {
    stock: Math.max(0, Math.trunc(l.availableStock ?? 0)),
    price: typeof l.price === "number" ? l.price : null,
    locked: l.isLocked === true || l.isFrozen === true || l.isSuspended === true,
    noPriceIncrease: l.priceIncreaseDisabled === true,
    noPriceDecrease: l.priceDecreaseDisabled === true,
    noStockDecrease: l.stockDecreaseDisabled === true,
    raw: l,
  };
}

/** "Done" tek başına başarı değildir: kalem hatası ya da fiyat kilidi ayrıca okunur. */
export function readHepsiburadaResult(
  data: Awaited<ReturnType<typeof getUploadResult>>["data"],
  ids: string[],
): Map<string, ItemResult> {
  const status = (data.status ?? "").toLowerCase();
  const finished = status === "done" || status === "failed";
  return new Map(ids.map((id): [string, ItemResult] => {
    if (!finished) return [id, { verdict: "pending", reason: null }];
    const error = (data.errors ?? []).find((e) => e.hepsiburadaSku === id);
    if (error) {
      const codes = (error.errors ?? []).filter(Boolean);
      return [id, { verdict: "rejected", reason: codes.length > 0 ? clip(codes.map((c) => HB_REASONS[c] ?? c).join(" ")) : "Hepsiburada neden yazmadı." }];
    }
    const lock = (data.priceValidations ?? []).find((v) => v.hepsiburadaSku === id && /lock/i.test(v.type ?? ""));
    if (lock) {
      const range = lock.minPrice && lock.maxPrice ? ` ${money(lock.minPrice)} ile ${money(lock.maxPrice)} arasında bir fiyat gir.` : "";
      return [id, { verdict: "rejected", reason: `Fiyat ${/min/i.test(lock.type ?? "") ? "çok düşük" : "çok yüksek"} bulundu ve ilan kilitlendi.${range}` }];
    }
    if (status === "failed") return [id, { verdict: "rejected", reason: "Hepsiburada güncellemeyi tamamlayamadı." }];
    return [id, { verdict: "accepted", reason: null }];
  }));
}

export const hepsiburadaIo: StoreIo = {
  async read(ids) {
    const out = new Map<string, LiveListing>();
    for (let i = 0; i < ids.length; i += 50) {
      const part = ids.slice(i, i + 50);
      const res = await getListings({ hbSkuList: part, limit: part.length });
      for (const l of res.data.listings ?? []) {
        if (l.hepsiburadaSku && part.includes(l.hepsiburadaSku) && typeof l.availableStock === "number") out.set(l.hepsiburadaSku, hepsiburadaLive(l));
      }
    }
    return out;
  },
  async send(kind, rows) {
    try {
      const res = kind === "stock"
        ? await uploadStock(rows.map((r) => ({ hepsiburadaSku: r.id, availableStock: r.value })))
        : await uploadPrice(rows.map((r) => ({ hepsiburadaSku: r.id, price: r.value })));
      return res.data?.id ? String(res.data.id) : null;
    } catch (err) {
      return rethrowSend(err, "Hepsiburada");
    }
  },
  async result(kind, batchId, ids) {
    const res = await getUploadResult(kind === "stock" ? "stock-uploads" : "price-uploads", batchId);
    return readHepsiburadaResult(res.data, ids);
  },
};
