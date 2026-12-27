// v1.6 — Trendyol Marketplace client.
//
// Çoğunlukla OKUMA (GET). Üç CANLI YAZMA vardır: updateStock ve updatePrice (stok ve
// fiyat; yalnız marketplace-store-io.ts çağırır) ile changeCargoProvider. Yazmalar yeniden
// denenmez; sonuç getBatchRequestResult ile sorulur. Testler gerçek client'a gitmez.
//
// Kaynak: docs/trendyol-stage-collection.json (KESİN endpoint/method/header
// kaynağı). Collection STAGE; base URL ve kimlik env'den gelir, demo token
// HARDCODE EDİLMEZ. Biz PROD kullanıyoruz (base URL varsayılanı PROD).
//
// Endpoint (collection "Get Order Packages"):
//   GET {base}/integration/order/sellers/{sellerId}/orders
// Header'lar (collection "Create a Test Order" gerçek başlık seti):
//   Authorization: Basic base64(apiKey:apiSecret)
//   SellerID: {sellerId}
//   User-Agent: {sellerId} - SelfIntegration   (collection literal: "2738 ")

import { env } from "../../config/env.js";
import { AppError } from "../errors.js";

const ORDERS_TIMEOUT_MS = 15_000;
const WRITE_TIMEOUT_MS = 20_000;
// Read-only GET'lerde geçici hata (ağ kopması / timeout / 429 / 5xx) sınırlı kez
// yeniden denenir. Railway↔Trendyol arasındaki anlık "fetch failed" kopmaları çoğu
// zaman tek bir denemede geçer; YAZMALAR (updateStock / etiket) ASLA yeniden denenmez.
const GET_MAX_ATTEMPTS = 3;
const GET_RETRY_BASE_MS = 400;

export class TrendyolNotConfiguredError extends AppError {
  constructor(message = "Trendyol API kimliği yapılandırılmamış (TRENDYOL_SELLER_ID / API_KEY / API_SECRET).") {
    super("TRENDYOL_NOT_CONFIGURED", message, 503);
  }
}

export class TrendyolApiError extends AppError {
  readonly upstreamStatus: number;
  constructor(upstreamStatus: number, message: string) {
    super("TRENDYOL_API_ERROR", message, 502);
    this.upstreamStatus = upstreamStatus;
  }
}

export function isTrendyolConfigured(): boolean {
  return Boolean(env.trendyolSellerId && env.trendyolApiKey && env.trendyolApiSecret);
}

function buildHeaders(): Record<string, string> {
  const token = Buffer.from(`${env.trendyolApiKey}:${env.trendyolApiSecret}`).toString("base64");
  return {
    Authorization: `Basic ${token}`,
    SellerID: env.trendyolSellerId,
    "User-Agent": `${env.trendyolSellerId} - SelfIntegration`,
    Accept: "application/json",
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 429 / 5xx geçici sayılır (yeniden denenir); diğer 4xx kalıcı (kimlik/parametre
// hatası — yeniden denemek anlamsız, hemen fırlatılır).
function isRetryableStatus(status: number): boolean {
  return status === 429 || status === 502 || status === 503 || status === 504;
}

// Read-only GET → JSON, timeout + geçici hatalarda yeniden deneme ile. Ağ/timeout
// hatası TrendyolApiError(0)'a, 2xx olmayan yanıt TrendyolApiError(status)'a sarılır
// (eski davranışla aynı tipler). `errLabel` 2xx-olmayan yanıtın kullanıcı mesajıdır.
async function trendyolGetJson<T>(url: URL, errLabel: string): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= GET_MAX_ATTEMPTS; attempt += 1) {
    let res: Response;
    try {
      res = await fetch(url, {
        method: "GET",
        headers: buildHeaders(),
        signal: AbortSignal.timeout(ORDERS_TIMEOUT_MS),
      });
    } catch (err) {
      // Ağ/timeout — geçici say, kısa backoff ile yeniden dene.
      const msg = err instanceof Error ? err.message : String(err);
      lastErr = new TrendyolApiError(0, `Trendyol'a bağlanılamadı: ${msg}`);
      if (attempt < GET_MAX_ATTEMPTS) {
        await sleep(GET_RETRY_BASE_MS * attempt);
        continue;
      }
      throw lastErr;
    }

    if (!res.ok) {
      let body = "";
      try {
        body = (await res.text()).slice(0, 500);
      } catch {
        // yut
      }
      const apiErr = new TrendyolApiError(res.status, `${errLabel} (HTTP ${res.status}). ${body}`);
      if (isRetryableStatus(res.status) && attempt < GET_MAX_ATTEMPTS) {
        lastErr = apiErr;
        await sleep(GET_RETRY_BASE_MS * attempt);
        continue;
      }
      throw apiErr;
    }

    return (await res.json()) as T;
  }
  // Döngü her zaman ya döner ya fırlatır; teorik olarak ulaşılmaz.
  throw lastErr ?? new TrendyolApiError(0, `${errLabel} başarısız.`);
}

export type GetOrdersParams = {
  status?: string;
  orderNumber?: string; // tek siparişin paketleri (tarih aralığı yine uygulanır)
  // ms epoch (Trendyol startDate/endDate ms cinsindendir)
  startDate?: number;
  endDate?: number;
  page?: number;
  size?: number;
  orderByField?: string;
  orderByDirection?: "ASC" | "DESC";
};

// Trendyol orders yanıtı (yalnız kullandığımız alanlar; yanıt daha geniş olabilir).
// id = orderLineId: satır granülerliğinde idempotensi anahtarı (kısmi iptal olur).
// orderLineItemStatusName = satır bazlı status; paket status'undan farklı olabilir
// (bir pakette bir satır iptal, diğeri canlı olabilir) → varsa bunu kullanırız.
export type TrendyolOrderLine = {
  id?: number | string;
  barcode?: string;
  quantity?: number;
  productName?: string;
  merchantSku?: string;
  sku?: string;
  price?: number;
  amount?: number;          // satır toplam tutarı (genelde price × quantity)
  discount?: number;        // satıcı indirimi (satır)
  productSize?: string;     // beden
  productColor?: string;    // renk
  orderLineItemStatusName?: string;
  // Finans özeti (insights) için: TY'nin satıra yazdığı oranlar (yüzde, ör. 20 / 13).
  vatRate?: number;         // KDV oranı
  commission?: number;      // komisyon oranı
  // Yeni sipariş API sürümünün alan adları (eski price/amount yoksa bunlar okunur).
  lineUnitPrice?: number;
  lineGrossAmount?: number;
};

// Sipariş teslimat/fatura adresi (yalnız görünümde kullandığımız alanlar).
export type TrendyolAddress = {
  city?: string;
  district?: string;
  neighborhood?: string;
  fullAddress?: string;
  fullName?: string;
};

export type TrendyolOrder = {
  orderNumber?: string;
  orderDate?: number;
  status?: string;
  shipmentPackageStatus?: string;
  grossAmount?: number;
  totalPrice?: number;
  totalDiscount?: number;
  customerFirstName?: string;
  customerLastName?: string;
  lines?: TrendyolOrderLine[];
  // ── Görünüm alanları (aynı getOrders yanıtında gelir; stok akışı kullanmaz) ──
  id?: number | string;            // shipmentPackageId
  shipmentPackageId?: number | string;
  cargoTrackingNumber?: number | string;
  cargoProviderName?: string;
  cargoTrackingLink?: string;
  invoiceLink?: string;
  agreedDeliveryDate?: number;       // ms — "kalan süre" hesabı
  estimatedDeliveryStartDate?: number;
  estimatedDeliveryEndDate?: number;
  lastModifiedDate?: number;
  shipmentAddress?: TrendyolAddress;
  invoiceAddress?: TrendyolAddress;
};

export type TrendyolOrdersResponse = {
  page?: number;
  size?: number;
  totalPages?: number;
  totalElements?: number;
  content?: TrendyolOrder[];
};

// GET sipariş paketleri. Read-only. Yapılandırma yoksa veya yanıt 2xx değilse
// tipli hata fırlatır. Ağ/timeout hatası da TrendyolApiError'a sarılır.
export async function getOrders(params: GetOrdersParams = {}): Promise<TrendyolOrdersResponse> {
  if (!isTrendyolConfigured()) {
    throw new TrendyolNotConfiguredError();
  }

  const url = new URL(
    `${env.trendyolApiBaseUrl}/integration/order/sellers/${env.trendyolSellerId}/orders`,
  );
  if (params.status) url.searchParams.set("status", params.status);
  if (params.orderNumber) url.searchParams.set("orderNumber", params.orderNumber);
  if (params.startDate !== undefined) url.searchParams.set("startDate", String(params.startDate));
  if (params.endDate !== undefined) url.searchParams.set("endDate", String(params.endDate));
  if (params.page !== undefined) url.searchParams.set("page", String(params.page));
  if (params.size !== undefined) url.searchParams.set("size", String(params.size));
  if (params.orderByField) url.searchParams.set("orderByField", params.orderByField);
  if (params.orderByDirection) url.searchParams.set("orderByDirection", params.orderByDirection);

  return trendyolGetJson<TrendyolOrdersResponse>(url, "Trendyol siparişleri alınamadı");
}

// ── Muhasebe & finans (cari hesap ekstresi) — read-only ─────────────────────
//
// GET {base}/integration/finance/che/sellers/{sellerId}/settlements      (Sale | Return)
// GET {base}/integration/finance/che/sellers/{sellerId}/otherfinancials  (PaymentOrder |
//     DeductionInvoices | …) — her istekte TEK transactionType.
// startDate/endDate ms ve ZORUNLU; aralık en fazla 15 gün. size 500 | 1000.
// Kayıt sipariş TESLİM edildikten sonra oluşur (taze siparişin kaydı yoktur).
// Kaynak: developers.trendyol.com "Current Account Statement Integration".

export type TrendyolFinanceRecord = {
  id?: string;
  transactionDate?: number;
  barcode?: string;
  transactionType?: string;
  description?: string;
  debt?: number;
  credit?: number;
  commissionRate?: number;
  commissionAmount?: number;
  sellerRevenue?: number;
  orderNumber?: string;
  paymentOrderId?: number | string | null;
  paymentDate?: number | null;
  orderDate?: number;
  shipmentPackageId?: number | string;
};

export type TrendyolFinanceResponse = {
  page?: number;
  size?: number;
  totalPages?: number;
  totalElements?: number;
  content?: TrendyolFinanceRecord[];
};

export type GetFinanceParams = {
  transactionType: string;
  startDate: number; // ms
  endDate: number;   // ms (startDate'ten en fazla 15 gün sonra)
  page?: number;
  size?: number;
};

async function getFinance(
  kind: "settlements" | "otherfinancials",
  params: GetFinanceParams,
): Promise<TrendyolFinanceResponse> {
  if (!isTrendyolConfigured()) {
    throw new TrendyolNotConfiguredError();
  }
  const url = new URL(
    `${env.trendyolApiBaseUrl}/integration/finance/che/sellers/${env.trendyolSellerId}/${kind}`,
  );
  url.searchParams.set("transactionType", params.transactionType);
  url.searchParams.set("startDate", String(params.startDate));
  url.searchParams.set("endDate", String(params.endDate));
  url.searchParams.set("page", String(params.page ?? 0));
  url.searchParams.set("size", String(params.size ?? 500));
  return trendyolGetJson<TrendyolFinanceResponse>(url, "Trendyol cari hesap ekstresi alınamadı");
}

export function getSettlements(params: GetFinanceParams): Promise<TrendyolFinanceResponse> {
  return getFinance("settlements", params);
}

export function getOtherFinancials(params: GetFinanceParams): Promise<TrendyolFinanceResponse> {
  return getFinance("otherfinancials", params);
}

// GET {base}/integration/finance/che/sellers/{sellerId}/cargo-invoice/{invoiceSerialNumber}/items
// invoiceSerialNumber = DeductionInvoices kaydındaki "Kargo Fatura" satırının id'si.
// Paket başına kargo bedeli (gönderim + iade kargosu).
export type TrendyolCargoInvoiceItem = {
  shipmentPackageType?: string;
  parcelUniqueId?: number | string;
  orderNumber?: string;
  amount?: number;
  desi?: number;
};

export type TrendyolCargoInvoiceResponse = {
  page?: number;
  totalPages?: number;
  content?: TrendyolCargoInvoiceItem[];
};

export async function getCargoInvoiceItems(
  invoiceSerialNumber: string,
  page = 0,
): Promise<TrendyolCargoInvoiceResponse> {
  if (!isTrendyolConfigured()) {
    throw new TrendyolNotConfiguredError();
  }
  const url = new URL(
    `${env.trendyolApiBaseUrl}/integration/finance/che/sellers/${env.trendyolSellerId}/cargo-invoice/${encodeURIComponent(invoiceSerialNumber)}/items`,
  );
  url.searchParams.set("page", String(page));
  url.searchParams.set("size", "500");
  const raw = await trendyolGetJson<TrendyolCargoInvoiceResponse | TrendyolCargoInvoiceItem[]>(
    url,
    "Trendyol kargo faturası alınamadı",
  );
  // Belge yanıtın sayfalı mı düz dizi mi olduğunu kesin söylemiyor: ikisini de kabul et.
  return Array.isArray(raw) ? { page: 0, totalPages: 1, content: raw } : raw;
}

// ── Ürün listesi (read-only) ────────────────────────────────────────────────
//
// GET {base}/integration/product/sellers/{sellerId}/products/approved
// Yanıt: { totalElements, totalPages, page, size, content: [ { productMainId,
//   title, images, variants: [ { barcode, stockCode, stock:{quantity},
//   price:{salePrice,listPrice}, onSale, archived, productUrl } ] } ] }
// barkod/stok/fiyat ürün üstünde DEĞİL, variants[] içindedir.

// Ürün (renk gibi) ya da varyant (beden gibi) düzeyinde özellik.
export type TrendyolAttribute = { attributeId?: number; attributeName?: string; attributeValue?: string };

export type TrendyolVariant = {
  barcode?: string;
  stockCode?: string;
  attributes?: TrendyolAttribute[];
  onSale?: boolean;
  archived?: boolean;
  locked?: boolean;
  lockReason?: string | null;
  productUrl?: string;
  stock?: { quantity?: number };
  price?: { salePrice?: number; listPrice?: number; priceSeenByCustomer?: number };
};

export type TrendyolProduct = {
  productMainId?: string;
  title?: string;
  // V2 yanıtı markayı { id, name } olarak döndürebilir; eski biçim düz metin.
  brand?: string | { id?: number; name?: string };
  category?: string;
  images?: Array<{ url?: string }>;
  attributes?: TrendyolAttribute[];
  variants?: TrendyolVariant[];
};

export type TrendyolProductsResponse = {
  totalElements?: number;
  totalPages?: number;
  page?: number;
  size?: number;
  content?: TrendyolProduct[];
};

export type GetApprovedProductsParams = {
  page?: number;
  size?: number;
};

export async function getApprovedProducts(
  params: GetApprovedProductsParams = {},
): Promise<TrendyolProductsResponse> {
  if (!isTrendyolConfigured()) {
    throw new TrendyolNotConfiguredError();
  }

  const url = new URL(
    `${env.trendyolApiBaseUrl}/integration/product/sellers/${env.trendyolSellerId}/products/approved`,
  );
  url.searchParams.set("page", String(params.page ?? 0));
  url.searchParams.set("size", String(params.size ?? 50));

  return trendyolGetJson<TrendyolProductsResponse>(url, "Trendyol ürünleri alınamadı");
}

// ── Stok ve fiyat güncelleme / CANLI YAZMA ──────────────────────────────────
//
// POST {base}/integration/inventory/sellers/{sellerId}/products/price-and-inventory
//   { "items": [ { "barcode", "quantity"?, "salePrice"?, "listPrice"? } ] }
// Yanıt async batch: { "batchRequestId": "..." }; 2xx "uygulandı" DEMEK DEĞİLDİR,
// sonuç getBatchRequestResult'tan kalem kalem okunur.
//
// Stok ve fiyat iki ayrı metottur: updateStock gövdeyi yalnız barcode + quantity ile
// kurar, yanlış bir çağıran bile stok gönderirken fiyatı değiştiremez.
export type TrendyolStockItem = {
  barcode: string;
  quantity: number;
};

export type TrendyolBatchSubmitResponse = {
  batchRequestId?: string;
};

export async function updateStock(items: TrendyolStockItem[]): Promise<TrendyolBatchSubmitResponse> {
  if (!isTrendyolConfigured()) {
    throw new TrendyolNotConfiguredError();
  }
  if (items.length === 0) {
    // Boş gönderim anlamsız; çağıran zaten boşsa hiç çağırmamalı (savunmacı).
    return {};
  }
  // STOK-ONLY whitelist: gövdeyi yalnız barcode+quantity ile yeniden kur; gelen
  // nesnedeki başka HİÇBİR alan (özellikle fiyat) tele çıkmaz.
  return postPriceAndInventory(
    items.map((i) => ({ barcode: i.barcode, quantity: i.quantity })),
    "Trendyol stok güncellemesi gönderilemedi",
  );
}

// İki yazmanın ortak isteği. Yeniden DENENMEZ (yazma).
async function postPriceAndInventory(items: unknown[], errLabel: string): Promise<TrendyolBatchSubmitResponse> {
  if (!isTrendyolConfigured()) throw new TrendyolNotConfiguredError();
  const url = new URL(
    `${env.trendyolApiBaseUrl}/integration/inventory/sellers/${env.trendyolSellerId}/products/price-and-inventory`,
  );

  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { ...buildHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify({ items }),
      signal: AbortSignal.timeout(WRITE_TIMEOUT_MS),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new TrendyolApiError(0, `Trendyol'a bağlanılamadı: ${msg}`);
  }

  if (!res.ok) {
    let body = "";
    try {
      body = (await res.text()).slice(0, 500);
    } catch {
      // yut
    }
    throw new TrendyolApiError(res.status, `${errLabel} (HTTP ${res.status}). ${body}`);
  }

  return (await res.json()) as TrendyolBatchSubmitResponse;
}

// Fiyat yazma (Stok ve fiyat ekranı). Stoktan BİLEREK ayrı metot: updateStock gövdesi
// fiyat taşıyamaz, bu da adet taşıyamaz. listPrice, salePrice'tan düşük olamaz (TY kuralı).
export type TrendyolPriceItem = { barcode: string; salePrice: number; listPrice: number };

export async function updatePrice(items: TrendyolPriceItem[]): Promise<TrendyolBatchSubmitResponse> {
  if (items.length === 0) return {};
  return postPriceAndInventory(
    items.map((i) => ({ barcode: i.barcode, salePrice: i.salePrice, listPrice: i.listPrice })),
    "Trendyol fiyat güncellemesi gönderilemedi",
  );
}

// GET {base}/integration/product/sellers/{sellerId}/products/approved/inventory-and-price?barcode=…
// Tek ilanın mağazadaki anlık stok ve fiyatı (yalnız okuma). Listede yoksa null.
export type TrendyolLiveListing = { barcode?: string; quantity?: number; salePrice?: number; listPrice?: number };

export async function getLiveListing(barcode: string): Promise<TrendyolLiveListing | null> {
  if (!isTrendyolConfigured()) throw new TrendyolNotConfiguredError();
  const url = new URL(
    `${env.trendyolApiBaseUrl}/integration/product/sellers/${env.trendyolSellerId}/products/approved/inventory-and-price`,
  );
  url.searchParams.set("barcode", barcode);
  url.searchParams.set("page", "0");
  url.searchParams.set("size", "100");
  const res = await trendyolGetJson<{ content?: Array<{ variants?: TrendyolLiveListing[] }> }>(url, "Trendyol ilanı okunamadı");
  for (const content of res.content ?? []) {
    const hit = (content.variants ?? []).find((v) => String(v.barcode ?? "") === barcode);
    if (hit) return hit;
  }
  return null;
}

// GET {base}/integration/product/sellers/{sellerId}/products/batch-requests/{batchRequestId}
// Yazmanın gerçekten uygulanıp uygulanmadığını DOĞRULAR. Trendyol'un kanonik batch
// sonucu şekli (yanıt collection'da boş döndüğü için savunmacı/hepsi opsiyonel):
//   { status, batchRequestId, itemCount, failedItemCount, items: [
//       { requestItem: { barcode, quantity, ... }, status: 'SUCCESS'|'FAILED'|...,
//         failureReasons: ["..."] } ] }
// status üst seviyede 'COMPLETED' olunca itemlar kesinleşir; 'PROCESSING' ise
// henüz hazır değil (çağıran tekrar poll'lar).
export type TrendyolBatchItem = {
  requestItem?: { barcode?: string; quantity?: number; sellerId?: number };
  status?: string; // SUCCESS / FAILED / INVALID …
  failureReasons?: string[];
};

export type TrendyolBatchResult = {
  batchRequestId?: string;
  status?: string; // COMPLETED / PROCESSING …
  itemCount?: number;
  failedItemCount?: number;
  items?: TrendyolBatchItem[];
};

export async function getBatchRequestResult(batchRequestId: string): Promise<TrendyolBatchResult> {
  if (!isTrendyolConfigured()) {
    throw new TrendyolNotConfiguredError();
  }

  const url = new URL(
    `${env.trendyolApiBaseUrl}/integration/product/sellers/${env.trendyolSellerId}/products/batch-requests/${encodeURIComponent(batchRequestId)}`,
  );

  return trendyolGetJson<TrendyolBatchResult>(url, "Trendyol batch sonucu alınamadı");
}

// ── Kargo etiketi / Ortak Etiket (Common Label) — Faz 2 (YAZMA) ──────────────
//
// POST {base}/integration/sellers/{sellerId}/common-label/{cargoTrackingNumber}
//   body: { format: "ZPL" | "PDF", boxQuantity?, volumetricHeight? } → etiketi OLUŞTURUR.
// GET  aynı path → oluşan etiketi DÖNDÜRÜR (oluşturma async olabilir → çağıran retry'lar).
// Kaynak: docs/trendyol-stage-collection.json "Common Label Integration".
//
// !!! requestCommonLabel CANLI TY'ye yazar (etiket/barkod oluşturur). Yalnız
// order-label.service tarafından (marketplaceFulfillmentEnabled flag + UI onayı)
// çağrılmalı. Smoke offline enjekte client kullanır.
//
// GET yanıt şekli collection'da BELGELENMEMİŞ (boş örnek). Bu yüzden getCommonLabel
// content-type'a göre savunmacı döndürür: json | base64(binary: PDF/ZPL/png) | text.
// İlk gerçek yazmada şekil netleşir; frontend üç biçimi de ele alır.

export type CommonLabelFormat = "ZPL" | "PDF";

export async function requestCommonLabel(
  cargoTrackingNumber: string,
  format: CommonLabelFormat = "ZPL",
): Promise<void> {
  if (!isTrendyolConfigured()) {
    throw new TrendyolNotConfiguredError();
  }
  const url = new URL(
    `${env.trendyolApiBaseUrl}/integration/sellers/${env.trendyolSellerId}/common-label/${encodeURIComponent(cargoTrackingNumber)}`,
  );

  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { ...buildHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify({ format }),
      signal: AbortSignal.timeout(WRITE_TIMEOUT_MS),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new TrendyolApiError(0, `Trendyol'a bağlanılamadı: ${msg}`);
  }

  if (!res.ok) {
    let body = "";
    try { body = (await res.text()).slice(0, 500); } catch { /* yut */ }
    throw new TrendyolApiError(res.status, `Trendyol kargo etiketi oluşturulamadı (HTTP ${res.status}). ${body}`);
  }
  // Yanıt gövdesi genelde anlamsız/boş; yutulur.
}

export type CommonLabelResult = {
  contentType: string;
  base64?: string; // binary yanıt (PDF / octet-stream / image)
  text?: string;   // metin yanıt (ZPL)
  json?: unknown;  // json yanıt (bilinmeyen şekil — frontend ham gösterir)
};

export async function getCommonLabel(cargoTrackingNumber: string): Promise<CommonLabelResult> {
  if (!isTrendyolConfigured()) {
    throw new TrendyolNotConfiguredError();
  }
  const url = new URL(
    `${env.trendyolApiBaseUrl}/integration/sellers/${env.trendyolSellerId}/common-label/${encodeURIComponent(cargoTrackingNumber)}`,
  );

  let res: Response;
  try {
    res = await fetch(url, {
      method: "GET",
      headers: buildHeaders(),
      signal: AbortSignal.timeout(ORDERS_TIMEOUT_MS),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new TrendyolApiError(0, `Trendyol'a bağlanılamadı: ${msg}`);
  }

  if (!res.ok) {
    let body = "";
    try { body = (await res.text()).slice(0, 500); } catch { /* yut */ }
    throw new TrendyolApiError(res.status, `Trendyol kargo etiketi alınamadı (HTTP ${res.status}). ${body}`);
  }

  const contentType = res.headers.get("content-type") || "";
  if (contentType.includes("application/json")) {
    return { contentType, json: await res.json() };
  }
  if (/pdf|octet-stream|image|zpl/i.test(contentType)) {
    const buf = Buffer.from(await res.arrayBuffer());
    return { contentType, base64: buf.toString("base64") };
  }
  return { contentType, text: await res.text() };
}

// ── Kargo firması değiştirme (Change Cargo Provider) — Faz 2 (YAZMA) ──────────
//
// PUT {base}/integration/order/sellers/{sellerId}/shipment-packages/{packageId}/cargo-providers
//   body: { cargoProvider: "<KOD>" }  → paketin kargo firmasını değiştirir.
// Kaynak: docs/trendyol-stage-collection.json "Change Cargo Provider (Paket Kargo
// Firması Değiştirme)" + developers.trendyol.com. Geçerli KODlar order-cargo.service
// içindeki whitelist'tedir (YKMP/ARASMP/PTTMP/…); client KOD doğrulamaz, sadece gönderir.
//
// !!! changeCargoProvider CANLI TY'ye yazar (gerçek müşteri paketinin kargosunu
// değiştirir). Yalnız order-cargo.service tarafından (marketplaceFulfillmentEnabled
// flag + UI onayı + whitelist doğrulaması) çağrılmalı. Smoke offline enjekte client
// kullanır. YAZMA → ASLA yeniden denenmez (TY: paket başına 5 dk'da yalnız 1 değişiklik).
//
// TY değişikliği ASYNC uygular; 200 "uygulandı" DEMEK DEĞİLDİR. Teyit order-cargo.service
// (getCargoChangeStatuses → orderNumber ile hedefli getOrders) üzerinden yapılır.
export async function changeCargoProvider(
  packageId: string,
  cargoProvider: string,
): Promise<void> {
  if (!isTrendyolConfigured()) {
    throw new TrendyolNotConfiguredError();
  }
  const url = new URL(
    `${env.trendyolApiBaseUrl}/integration/order/sellers/${env.trendyolSellerId}/shipment-packages/${encodeURIComponent(packageId)}/cargo-providers`,
  );

  let res: Response;
  try {
    res = await fetch(url, {
      method: "PUT",
      headers: { ...buildHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify({ cargoProvider }),
      signal: AbortSignal.timeout(WRITE_TIMEOUT_MS),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new TrendyolApiError(0, `Trendyol'a bağlanılamadı: ${msg}`);
  }

  if (!res.ok) {
    let body = "";
    try { body = (await res.text()).slice(0, 500); } catch { /* yut */ }
    throw new TrendyolApiError(res.status, `Trendyol kargo firması değiştirilemedi (HTTP ${res.status}). ${body}`);
  }
  // Yanıt gövdesi genelde boş/anlamsız; yutulur.
}
