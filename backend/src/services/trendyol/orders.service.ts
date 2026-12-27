// Trendyol siparişlerinin GÖRÜNÜMÜ (Siparişler ekranı) — SALT-OKUMA.
//
// marketplace_sync_enabled (migration 0242) kapalıyken MarketplaceSyncDisabledError döner.

import { pool } from "../../db/connection.js";
import { AppError } from "../errors.js";
import { getSettings } from "../settings.service.js";
import { notifyNewChannelOrdersNow } from "../notification-scheduler.js";
import {
  getOrders as defaultGetOrders,
  TrendyolApiError,
  type GetOrdersParams,
  type TrendyolOrder,
  type TrendyolOrdersResponse,
} from "./client.js";
import {
  findCargoChangeForOrder,
  hasTrackedCargoChanges,
  resolveCargoChange,
  type CargoChangeView,
} from "./cargo-change-tracker.js";

export class MarketplaceSyncDisabledError extends AppError {
  constructor(message = "Pazaryeri kapalı. Ayarlar → Pazaryeri'nden 'Pazaryeri entegrasyonu'nu açın.") {
    super("MARKETPLACE_SYNC_DISABLED", message, 409);
  }
}

// ════════════════════════════════════════════════════════════════════════════
// Sipariş GÖRÜNÜMÜ (read-only liste) — Pazaryeri Siparişleri ekranını besler.
//
// TY siparişlerini çekip her satırı TY ürün fotoğrafı/başlığıyla zenginleştirir
// (channel_products snapshot). Hiçbir yazma yok, stoğa dokunmaz.
// ════════════════════════════════════════════════════════════════════════════

export type OrderSourceDeps = {
  // Test/izolasyon için enjekte edilebilir. Varsayılan: gerçek Trendyol client.
  fetchOrders?: (params: GetOrdersParams) => Promise<TrendyolOrdersResponse>;
};

export type OrderTab = "yeni" | "isleme" | "tasima" | "teslim" | "yeniden" | "aski" | "diger";

// TY ham paket/satır durumu → ekran sekmesi. Saf (offline test edilebilir).
export function statusToTab(status: string | null | undefined): OrderTab {
  const s = (status ?? "").toLowerCase().replace(/[\s_-]/g, "");
  if (s === "awaiting") return "aski";
  // Yeni gelen sipariş = Created VEYA ReadyToShip (TY paketi yeni siparişte
  // shipmentPackageStatus="ReadyToShip" döner; canlı veriyle doğrulandı).
  if (s === "created" || s === "readytoship") return "yeni";
  if (s === "picking" || s === "invoiced") return "isleme";
  if (s === "shipped" || s === "atcollectionpoint") return "tasima";
  if (s === "delivered") return "teslim";
  if (s === "repack" || s === "undelivered") return "yeniden";
  // cancelled / returned / unsupplied / unpacked … → yalnız "Tüm"de görünür.
  return "diger";
}

// Fatura durumu: TY orders yanıtında invoiceLink çoğu zaman GELMEZ → paket durumu
// fatura adımını geçmişse "faturalandı" sayılır (kanıt yoksa "bekleniyor").
function isInvoiced(status: string | null | undefined, invoiceLink?: string): boolean {
  if (invoiceLink) return true;
  const s = (status ?? "").toLowerCase().replace(/[\s_-]/g, "");
  return s === "invoiced" || s === "shipped" || s === "atcollectionpoint" || s === "delivered";
}

export type DisplayLine = {
  lineId: string;
  barcode: string | null;
  quantity: number;
  productName: string | null;
  merchantSku: string | null;
  color: string | null;
  size: string | null;
  unitPrice: number | null;
  commissionRate: number | null; // TY satır komisyon oranı (%), finans özeti tahmini için
  vatRate: number | null;        // TY satır KDV oranı (%)
  imageUrl: string | null;     // channel_products.image_url (TY fotoğrafı)
  channelTitle: string | null; // channel_products.title
  productUrl: string | null;   // channel_products.product_url (TY ürün sayfası)
};

// Siparişler ekranı Trendyol ve Hepsiburada siparişlerini AYNI biçimde gösterir;
// HB görünümü (services/hepsiburada/orders.service.ts) bu tipleri kullanır.
export type MarketplaceChannel = "trendyol" | "hepsiburada";

export type DisplayOrder = {
  id: string;          // orderNumber[::packageId] — UI anahtarı (HB: "hb:" önekli)
  channel: MarketplaceChannel;
  orderNumber: string;
  packageId: string | null;
  status: string | null;
  tab: OrderTab;
  orderDate: number | null;          // ms
  agreedDeliveryDate: number | null; // ms — "kalan süre"
  lastModifiedDate: number | null;   // ms — son durum değişimi; teslim edilende ≈ teslim zamanı
  buyerName: string | null;
  city: string | null;
  district: string | null;
  cargoProvider: string | null;
  cargoTrackingNumber: string | null;
  cargoTrackingLink: string | null;
  saleAmount: number | null; // grossAmount (Satış Tutarı)
  discount: number | null;   // totalDiscount (Satıcı İndirim)
  billable: number | null;   // totalPrice (Faturalanacak)
  invoiced: boolean;
  lines: DisplayLine[];
  // Yalnız takip edilen bir kargo firması değişikliği varsa (cargo-change-tracker).
  cargoChange?: CargoChangeView;
  // Müşteri iade talebi açtı (HB: kalem durumu "Claim…"). Trendyol'da sipariş
  // verisinde gelmez (iade ayrı API) → alan yok.
  returnRequested?: boolean;
};

export type OrdersListResult = {
  orders: DisplayOrder[];
  tabCounts: Record<string, number>; // 'tum' + her sekme
  total: number;
};

// barcode → kanal snapshot'ı.
export type ChannelInfoMap = Map<string, { imageUrl: string | null; title: string | null; productUrl: string | null }>;

// 'tum' + her sekmenin paket sayısı.
export function countTabs(orders: DisplayOrder[]): Record<string, number> {
  const tabCounts: Record<string, number> = {
    tum: 0, yeni: 0, isleme: 0, tasima: 0, teslim: 0, yeniden: 0, aski: 0, diger: 0,
  };
  for (const o of orders) {
    tabCounts[o.tab] = (tabCounts[o.tab] ?? 0) + 1;
    tabCounts.tum += 1;
  }
  return tabCounts;
}

// Saf çekirdek: TY siparişleri + kanal-snapshot → görünüm. DB/ağ yok.
export function buildOrdersList(
  orders: TrendyolOrder[],
  channelMap: ChannelInfoMap,
): OrdersListResult {
  const out: DisplayOrder[] = [];
  const seen = new Set<string>();

  for (const o of orders) {
    const orderNumber = o.orderNumber ? String(o.orderNumber) : null;
    if (!orderNumber) continue;
    const pkgRaw = o.shipmentPackageId ?? o.id;
    const packageId = pkgRaw !== undefined && pkgRaw !== null && String(pkgRaw) !== "" ? String(pkgRaw) : null;
    const id = packageId ? `${orderNumber}::${packageId}` : orderNumber;
    if (seen.has(id)) continue; // ana pencere + Awaiting çağrısı çakışırsa tekrar sayma
    seen.add(id);

    const status = o.shipmentPackageStatus ?? o.status ?? null;
    const tab = statusToTab(status);
    const buyerName =
      [o.customerFirstName, o.customerLastName].filter(Boolean).join(" ").trim() || null;

    const lines = (o.lines ?? []).map((l, idx): DisplayLine => {
      const barcode = l.barcode ? String(l.barcode) : null;
      const ch = barcode ? channelMap.get(barcode) : undefined;
      const rawId = l.id;
      const lineId =
        rawId !== undefined && rawId !== null && String(rawId) !== ""
          ? String(rawId)
          : `${barcode ?? "nobc"}#${idx}`;
      return {
        lineId,
        barcode,
        quantity: Number.isFinite(l.quantity) && Number(l.quantity) > 0 ? Math.floor(Number(l.quantity)) : 1,
        productName: l.productName ?? null,
        merchantSku: l.merchantSku ?? l.sku ?? null,
        color: l.productColor ?? null,
        size: l.productSize ?? null,
        unitPrice: typeof l.price === "number" ? l.price : typeof l.lineUnitPrice === "number" ? l.lineUnitPrice : null,
        commissionRate: typeof l.commission === "number" && Number.isFinite(l.commission) ? l.commission : null,
        vatRate: typeof l.vatRate === "number" && Number.isFinite(l.vatRate) ? l.vatRate : null,
        imageUrl: ch?.imageUrl ?? null,
        channelTitle: ch?.title ?? null,
        productUrl: ch?.productUrl ?? null,
      };
    });

    out.push({
      id,
      channel: "trendyol",
      orderNumber,
      packageId,
      status,
      tab,
      orderDate: typeof o.orderDate === "number" ? o.orderDate : null,
      agreedDeliveryDate: typeof o.agreedDeliveryDate === "number" ? o.agreedDeliveryDate : null,
      lastModifiedDate: typeof o.lastModifiedDate === "number" ? o.lastModifiedDate : null,
      buyerName,
      city: o.shipmentAddress?.city ?? null,
      district: o.shipmentAddress?.district ?? null,
      cargoProvider: o.cargoProviderName ?? null,
      cargoTrackingNumber:
        o.cargoTrackingNumber !== undefined && o.cargoTrackingNumber !== null
          ? String(o.cargoTrackingNumber)
          : null,
      cargoTrackingLink: o.cargoTrackingLink ?? null,
      saleAmount: typeof o.grossAmount === "number" ? o.grossAmount : null,
      discount: typeof o.totalDiscount === "number" ? o.totalDiscount : null,
      billable: typeof o.totalPrice === "number" ? o.totalPrice : null,
      invoiced: isInvoiced(status, o.invoiceLink),
      lines,
    });
  }

  return { orders: out, tabCounts: countTabs(out), total: out.length };
}

// barcode'lar için channel_products (foto/başlık).
async function loadChannelInfo(barcodes: string[]): Promise<ChannelInfoMap> {
  const map: ChannelInfoMap = new Map();
  if (barcodes.length === 0) return map;
  const res = await pool.query<{ external_id: string; image_url: string | null; title: string | null; product_url: string | null }>(
    `SELECT external_id, image_url, title, product_url FROM channel_products
      WHERE channel = 'trendyol' AND external_id = ANY($1::text[])`,
    [barcodes],
  );
  for (const r of res.rows) map.set(r.external_id, { imageUrl: r.image_url, title: r.title, productUrl: r.product_url });
  return map;
}

export type OrdersListParams = {
  startDate?: number; // ms
  endDate?: number;   // ms
  windowDays?: number;
  includeAwaiting?: boolean; // 'Askıda' sekmesi için status=Awaiting ayrı çekilir
  force?: boolean;           // anlık önbelleği baypas et, canlı bekle ("Yenile")
};

const LIST_PAGE_SIZE = 200; // Trendyol orders üst sınırı
const LIST_MAX_PAGES = 25;
// Trendyol getOrders tek istekte EN FAZLA ~2 hafta aralığını GÜVENİLİR döndürür; daha
// geniş aralık tutarsız/eksik sonuç verir (canlı: 14g=14 sipariş ama 80g=yalnız 10 →
// daha genişte DAHA AZ!). Bu yüzden aralığı 14 günlük pencerelere bölüp ayrı ayrı çeker,
// buildOrdersList (orderNumber::packageId) ile dedup ederiz.
// NOT: TY orders API'si pratikte yalnız son ~3 ayı döndürür (daha eski pencereler boş
// gelir; o siparişler yalnız Trendyol panelinde görünür). MAX_WINDOWS bunu kapsar.
const LIST_CHUNK_DAYS = 14;
const LIST_MAX_WINDOWS = 14;
// Pencereler artık SIRAYLA değil sınırlı eşzamanlılıkla PARALEL çekilir → toplam gecikme
// ~pencere_sayısı kat düşer. 5 eşzamanlı küçük GET tek satıcı için TY'yi zorlamaz
// (rate-limit olursa client retry/backoff yumuşatır).
const LIST_CONCURRENCY = 5;

// ── Anlık (in-memory) snapshot önbelleği — stale-while-revalidate ────────────
// Backend tek, uzun ömürlü Railway süreci (poller de buna dayanır) → modül-düzeyi
// önbellek yeterli; DB'ye HİÇBİR sipariş yazılmaz (salt-okunur sınırı korunur).
// Snapshot pencereye (windowDays / tarih aralığı) göre anahtarlanır; poller varsayılan
// 90 günlük pencereyi ~3 dk'da bir ısıtır → ekran açılışı pratikte ANINDA.
// startedAt = canlı çekimin BAŞLADIĞI an: verinin en az bu kadar taze olduğu kesin.
// Hedefli sipariş tazelemeleriyle (aşağıda) hangisinin daha taze olduğu buna göre seçilir.
type OrdersSnapshot = { result: OrdersListResult; fetchedAt: number; startedAt: number; refreshing: boolean };
const snapshotCache = new Map<string, OrdersSnapshot>();
const SNAPSHOT_STALE_MS = 90_000; // bundan eskiyse arka planda tazele (poller kapalıysa kendini iyileştirir)
const SNAPSHOT_MAX_KEYS = 24;     // sınırsız tarih-aralığı anahtarı birikmesin

function cacheKey(p: OrdersListParams): string {
  if (p.startDate !== undefined || p.endDate !== undefined) {
    return `range:${p.startDate ?? ""}:${p.endDate ?? ""}:${p.includeAwaiting === false ? "0" : "1"}`;
  }
  return `win:${p.windowDays && p.windowDays > 0 ? p.windowDays : 90}`;
}

// ── Hedefli sipariş tazelemeleri (kargo değişikliği doğrulaması) ─────────────
// Tek bir siparişin paketleri TY'den ayrıca çekildiğinde (refreshOrderPackages) sonuç
// burada tutulur ve TÜM snapshot'lara yamanır → 90 günlük listeyi yeniden çekmeden
// ekran taze firmayı görür. Tazeleme başlamadan ÖNCE başlamış bir tam liste çekimi
// sonradan biterse (bayat veri) storeSnapshot yamayı yeniden uygular → taze firma
// eskisiyle EZİLMEZ. Kısa ömürlü: süre dolunca poller'ın tam çekimleri zaten tazedir.
type OrderRefresh = { orders: DisplayOrder[]; startedAt: number };
const orderRefreshes = new Map<string, OrderRefresh>(); // orderNumber → son hedefli tazeleme
const ORDER_REFRESH_TTL_MS = 15 * 60_000;

function pruneOrderRefreshes(now = Date.now()): void {
  for (const [orderNumber, r] of orderRefreshes) {
    if (now - r.startedAt > ORDER_REFRESH_TTL_MS) orderRefreshes.delete(orderNumber);
  }
}

// result içindeki siparişin paketlerini taze paketlerle değiştirir. Sipariş bu
// pencerede yoksa (başka tarih aralığı) null → pencereye YENİ sipariş enjekte edilmez.
function replaceOrderPackages(
  result: OrdersListResult,
  orderNumber: string,
  fresh: DisplayOrder[],
): OrdersListResult | null {
  const at = result.orders.findIndex(o => o.orderNumber === orderNumber);
  if (at < 0 || fresh.length === 0) return null;
  const rest = result.orders.filter(o => o.orderNumber !== orderNumber);
  const orders = [...rest.slice(0, at), ...fresh, ...rest.slice(at)];
  return { orders, tabCounts: countTabs(orders), total: orders.length };
}

// startedAt'ten SONRA başlamış hedefli tazelemeleri sonuca uygular.
function applyNewerOrderRefreshes(result: OrdersListResult, startedAt: number): OrdersListResult {
  pruneOrderRefreshes();
  let out = result;
  for (const [orderNumber, r] of orderRefreshes) {
    if (r.startedAt > startedAt) out = replaceOrderPackages(out, orderNumber, r.orders) ?? out;
  }
  return out;
}

// Saklanan (hedefli tazelemeler uygulanmış) sonucu döndürür.
function storeSnapshot(key: string, result: OrdersListResult, startedAt: number): OrdersListResult {
  const merged = applyNewerOrderRefreshes(result, startedAt);
  snapshotCache.set(key, { result: merged, fetchedAt: Date.now(), startedAt, refreshing: false });
  // Basit kapasite koruması: fazlaysa en eski fetchedAt'li anahtarı at.
  if (snapshotCache.size > SNAPSHOT_MAX_KEYS) {
    let oldestKey: string | null = null;
    let oldestAt = Infinity;
    for (const [k, v] of snapshotCache) {
      if (v.fetchedAt < oldestAt) {
        oldestAt = v.fetchedAt;
        oldestKey = k;
      }
    }
    if (oldestKey && oldestKey !== key) snapshotCache.delete(oldestKey);
  }
  return merged;
}

// "Yeni sipariş" bildirimini (notification-scheduler.ts checkNewChannelOrders)
// besler: bu ekran zaten salt-okunur canlı sipariş verisini çekmiş durumda,
// onu ayrıca "gördük" diye damgalıyoruz. Hata sızmaz (bildirim gecikir, ekran etkilenmez).
//
// order_date = Trendyol'un GERÇEK sipariş tarihi (bizim ne zaman gördüğümüz değil).
// checkNewChannelOrders BUNA göre filtreler — first_seen_at'e göre değil — çünkü
// first_seen_at yalnız "defterimiz ilk kez ne zaman doldu"yu yansıtır: geniş/eski
// bir pencere ilk kez çekildiğinde tüm geçmiş siparişler first_seen_at=now() alır
// ve YANLIŞLIKLA "yeni" sayılır (bkz. 0260 migration notu — canlı olayda yaşandı).
//
// Yeni satır yazıldıysa bildirim zamanlayıcının tikini beklemeden hemen gönderilir
// (notifyNewChannelOrdersNow; sessiz saat / zamanlayıcı kapalı kuralları orada).
// → yeni yazılan sipariş sayısı.
async function recordOrderSightings(result: OrdersListResult): Promise<number> {
  if (result.orders.length === 0) return 0;
  try {
    const params: unknown[] = [];
    const rows: string[] = [];
    let i = 1;
    for (const o of result.orders) {
      params.push("trendyol", o.orderNumber, o.buyerName, o.orderDate !== null ? new Date(o.orderDate) : null);
      rows.push(`($${i++}, $${i++}, $${i++}, $${i++})`);
    }
    const inserted = await pool.query(
      `INSERT INTO channel_order_sightings (channel, order_number, customer_name, order_date)
       VALUES ${rows.join(", ")}
       ON CONFLICT (channel, order_number) DO NOTHING
       RETURNING order_number`,
      params,
    );
    const count = inserted.rowCount ?? 0;
    if (count > 0) notifyNewChannelOrdersNow();
    return count;
  } catch (err) {
    console.error("[trendyol-orders] sipariş görülme kaydı hatası:", err instanceof Error ? err.message : err);
    return 0;
  }
}

// ── Hızlı yeni sipariş kontrolü (poller, ~1 dk) ──────────────────────────────
// Tam liste ısıtması (14 günlük pencereler + Askıda) ~3 dk'da bir; yeni siparişi
// daha erken yakalamak için yalnız son 2 günü TEK pencereyle çeker ve görülme
// kaydını yazar (→ anında bildirim). Yeni sipariş çıktıysa tam listeyi de hemen
// tazeler → bildirime dokunan kullanıcı siparişi listede görür. Salt-okuma.
const NEW_ORDER_LOOKBACK_MS = 2 * 86_400_000;

export async function checkNewTrendyolOrders(deps: OrderSourceDeps = {}): Promise<number> {
  const fetchOrders = deps.fetchOrders ?? defaultGetOrders;
  const endDate = Date.now();
  const raw: TrendyolOrder[] = [];
  await collectPages(fetchOrders, { startDate: endDate - NEW_ORDER_LOOKBACK_MS, endDate }, raw);
  const fresh = await recordOrderSightings(buildOrdersList(raw, new Map()));
  if (fresh > 0 && !deps.fetchOrders) void warmOrdersSnapshot();
  return fresh;
}

async function collectPages(
  fetchOrders: (params: GetOrdersParams) => Promise<TrendyolOrdersResponse>,
  base: GetOrdersParams,
  out: TrendyolOrder[],
): Promise<void> {
  let page = 0;
  while (page < LIST_MAX_PAGES) {
    const resp = await fetchOrders({ ...base, page, size: LIST_PAGE_SIZE });
    const content = resp.content ?? [];
    out.push(...content);
    const totalPages = resp.totalPages ?? 1;
    page += 1;
    if (page >= totalPages || content.length === 0) break;
  }
}

// items'ı en fazla `limit` eşzamanlı çalıştırır; sonuç sırası korunur. Harici bağımlılık yok.
async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workerCount = Math.max(1, Math.min(limit, items.length));
  const workers = Array.from({ length: workerCount }, async () => {
    for (;;) {
      const i = next;
      next += 1;
      if (i >= items.length) break;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

// Canlı çekim (önbelleksiz): pencereleri PARALEL çek (kısmi tolerans) → barkodları
// eşle/zenginleştir → saf görünüm. Bir pencere hata verse atlanır; TÜM pencereler
// başarısızsa hata fırlatır (üst katman snapshot'a düşer). Hiçbir kayıt yazmaz.
async function fetchOrdersListLive(
  params: OrdersListParams,
  fetchOrders: (params: GetOrdersParams) => Promise<TrendyolOrdersResponse>,
): Promise<OrdersListResult> {
  const windowDays = params.windowDays && params.windowDays > 0 ? params.windowDays : 90;
  const endDate = params.endDate ?? Date.now();
  const startDate = params.startDate ?? endDate - windowDays * 86_400_000;

  // Aralığı ≤14 günlük pencerelere böl (TY geniş aralığı reddediyor) → en yeniden eskiye.
  const windows: GetOrdersParams[] = [];
  let winEnd = endDate;
  let count = 0;
  while (winEnd > startDate && count < LIST_MAX_WINDOWS) {
    const winStart = Math.max(startDate, winEnd - LIST_CHUNK_DAYS * 86_400_000);
    windows.push({ startDate: winStart, endDate: winEnd });
    winEnd = winStart;
    count += 1;
  }
  // Askıdaki (onay bekleyen) paketler ayrı statüde gelir — güncel durum, tek pencere yeter.
  if (params.includeAwaiting !== false) {
    const awStart = Math.max(startDate, endDate - 14 * 86_400_000);
    windows.push({ status: "Awaiting", startDate: awStart, endDate });
  }

  let failed = 0;
  const perWindow = await mapWithConcurrency(windows, LIST_CONCURRENCY, async (w) => {
    const acc: TrendyolOrder[] = [];
    try {
      await collectPages(fetchOrders, w, acc);
    } catch (err) {
      // Kısmi tolerans: bu pencere atlanır, diğerleri akmaya devam eder.
      failed += 1;
      console.error("[trendyol-orders] pencere alınamadı:", err instanceof Error ? err.message : err);
    }
    return acc;
  });

  // Hiçbir pencere gelmediyse bu gerçek bir başarısızlık (boş yanıt DEĞİL) → fırlat ki
  // üst katman varsa son snapshot'a düşsün, yoksa hatayı göstersin.
  if (windows.length > 0 && failed === windows.length) {
    throw new TrendyolApiError(0, "Trendyol siparişleri alınamadı (tüm pencereler başarısız).");
  }

  const raw = perWindow.flat();
  const barcodes = [
    ...new Set(
      raw.flatMap(o => o.lines ?? []).map(l => (l.barcode ? String(l.barcode) : "")).filter(Boolean),
    ),
  ];
  const channelMap = await loadChannelInfo(barcodes);
  return buildOrdersList(raw, channelMap);
}

// Arka plan tazeleme: canlı çekip snapshot'ı günceller. Eşzamanlı tazelemeleri
// `refreshing` bayrağıyla tekilleştirir; hata SIZMAZ (eski snapshot durur). Hem
// stale-okuma yolundan hem poller ısıtmasından çağrılır.
async function revalidateSnapshot(key: string, params: OrdersListParams): Promise<void> {
  const cur = snapshotCache.get(key);
  if (cur?.refreshing) return;
  if (cur) cur.refreshing = true;
  try {
    const startedAt = Date.now();
    const fresh = await fetchOrdersListLive(params, defaultGetOrders);
    storeSnapshot(key, fresh, startedAt);
    void recordOrderSightings(fresh);
  } catch (err) {
    if (cur) cur.refreshing = false; // eski snapshot kalsın (bayat ama veri)
    console.error("[trendyol-orders] snapshot tazeleme hatası:", err instanceof Error ? err.message : err);
  }
}

// Poller çağırır: varsayılan 90 günlük pencerenin snapshot'ını arka planda sıcak tutar
// → kullanıcı ekranı açtığında canlı beklemeden ANINDA görür. Flag kontrolünü
// (marketplaceSyncEnabled) çağıran (poller) yapar.
export async function warmOrdersSnapshot(params: OrdersListParams = { windowDays: 90 }): Promise<void> {
  await revalidateSnapshot(cacheKey(params), params);
}

// Görünüm akışı (önbellekli, stale-while-revalidate):
//   • Test/enjeksiyon (deps.fetchOrders) → önbelleği baypas, saf canlı (deterministik).
//   • Snapshot varsa ANINDA döndür (+ bayatsa arka planda tazele). Poller sayesinde
//     steady-state'te her açılış anında.
//   • force → canlı bekle; başarısızsa snapshot'a düş ("Yenile" tazeyi getirir, TY
//     düşse bile eski veriyi korur).
//   • Hiç snapshot yoksa → canlı çek; başarısızsa hata (ilk açılış + TY tamamen düşük).
// Flag kapalıysa (marketplaceSyncEnabled) HER YOLDAN ÖNCE reddeder. Stoğa dokunmaz.
// Her yoldan dönen siparişlere takip edilen kargo değişikliği iliştirilir.
export async function listTrendyolOrders(
  params: OrdersListParams = {},
  deps: OrderSourceDeps = {},
): Promise<OrdersListResult> {
  const settings = await getSettings();
  if (!settings.marketplaceSyncEnabled) {
    throw new MarketplaceSyncDisabledError();
  }

  // Enjekte fetcher = smoke/test: önbelleği hiç kullanma (offline, deterministik).
  if (deps.fetchOrders) {
    return annotateCargoChanges(await fetchOrdersListLive(params, deps.fetchOrders));
  }

  const key = cacheKey(params);
  const cached = snapshotCache.get(key);

  // Taze yol: force değilse ve snapshot varsa anında döndür; bayatsa arka planda tazele.
  if (!params.force && cached) {
    if (Date.now() - cached.fetchedAt > SNAPSHOT_STALE_MS) {
      void revalidateSnapshot(key, params);
    }
    return annotateCargoChanges(cached.result);
  }

  // force ya da snapshot yok → canlı çek.
  try {
    const startedAt = Date.now();
    const fresh = await fetchOrdersListLive(params, defaultGetOrders);
    const stored = storeSnapshot(key, fresh, startedAt);
    void recordOrderSightings(fresh);
    return annotateCargoChanges(stored);
  } catch (err) {
    // force tazeleme başarısız ama elde eski snapshot varsa onu göster (hata yerine veri).
    if (cached) return annotateCargoChanges(cached.result);
    throw err;
  }
}

// Takip edilen kargo değişikliklerini siparişlere iliştirir (yeni nesnelerle; önbellekteki
// sonuç DEĞİŞTİRİLMEZ). Durum, sipariş üzerindeki güncel TY firma adından türetilir.
function annotateCargoChanges(result: OrdersListResult, now = Date.now()): OrdersListResult {
  if (!hasTrackedCargoChanges(now)) return result;
  const present = new Set(result.orders.map(o => o.packageId).filter((id): id is string => !!id));
  let touched = false;
  const orders = result.orders.map(o => {
    const entry = findCargoChangeForOrder(o, present, now);
    if (!entry) return o;
    touched = true;
    return { ...o, cargoChange: resolveCargoChange(entry, o.cargoProvider, now) };
  });
  return touched ? { ...result, orders } : result;
}

// ── Tek sipariş tazeleme (kargo değişikliği doğrulaması) ─────────────────────
// TY getOrders `orderNumber` filtresini destekler; tarih verilmezse yalnız son 1 haftaya,
// verilirse en fazla 2 haftaya bakar ve SİPARİŞ tarihine göre süzer. Bu yüzden pencere
// sipariş tarihinin etrafına (±, ≤13 gün) kurulur; tarih bilinmiyorsa son 13 gün.
const PACKAGE_LOOKUP_SPAN_MS = 13 * 86_400_000;

function packageLookupWindow(orderDate: number | null, now: number): { startDate: number; endDate: number } {
  if (orderDate === null) return { startDate: now - PACKAGE_LOOKUP_SPAN_MS, endDate: now };
  const startDate = orderDate - 86_400_000;
  return { startDate, endDate: Math.min(now, startDate + PACKAGE_LOOKUP_SPAN_MS) };
}

// Bir siparişin paketlerini TY'den CANLI çeker (tek küçük GET), görünüme çevirir,
// kaydeder ve tüm snapshot'lara yamar. Hiçbir paket gelmezse snapshot'lara dokunmaz.
// Flag kontrolü çağıranın sorumluluğundadır. Stoğa/DB'ye yazmaz.
export async function refreshOrderPackages(
  ref: { orderNumber: string; orderDate: number | null },
  deps: OrderSourceDeps = {},
): Promise<DisplayOrder[]> {
  const fetchOrders = deps.fetchOrders ?? defaultGetOrders;
  const startedAt = Date.now();
  const raw: TrendyolOrder[] = [];
  await collectPages(
    fetchOrders,
    { orderNumber: ref.orderNumber, ...packageLookupWindow(ref.orderDate, startedAt) },
    raw,
  );
  // TY filtreyi yok sayarsa bile yalnız bu siparişin paketleri alınır.
  const mine = raw.filter(o => String(o.orderNumber ?? "") === ref.orderNumber);
  const barcodes = [
    ...new Set(mine.flatMap(o => o.lines ?? []).map(l => (l.barcode ? String(l.barcode) : "")).filter(Boolean)),
  ];
  const channelMap = await loadChannelInfo(barcodes);
  const orders = buildOrdersList(mine, channelMap).orders;
  if (orders.length === 0) return orders;

  orderRefreshes.set(ref.orderNumber, { orders, startedAt });
  for (const snap of snapshotCache.values()) {
    if (snap.startedAt >= startedAt) continue; // snapshot zaten daha yeni
    const patched = replaceOrderPackages(snap.result, ref.orderNumber, orders);
    if (patched) snap.result = patched;
  }
  return orders;
}

// Elimizdeki EN TAZE veriden bir paketi bulur (ağ yok): önce hedefli tazelemeler,
// sonra snapshot'lar (en yeni başlayandan eskiye). TY paketi yeniden numaralandırdıysa
// ve siparişin tek paketi varsa ona düşer.
export function findKnownOrder(ref: { packageId: string; orderNumber?: string | null }): DisplayOrder | null {
  pruneOrderRefreshes();
  const pick = (orders: DisplayOrder[]): DisplayOrder | null => {
    const direct = orders.find(o => o.packageId === ref.packageId);
    if (direct) return direct;
    if (!ref.orderNumber) return null;
    const same = orders.filter(o => o.orderNumber === ref.orderNumber);
    return same.length === 1 ? same[0] : null;
  };
  const sources: Array<{ startedAt: number; orders: DisplayOrder[] }> = [
    ...orderRefreshes.values(),
    ...[...snapshotCache.values()].map(s => ({ startedAt: s.startedAt, orders: s.result.orders })),
  ].sort((a, b) => b.startedAt - a.startedAt);
  for (const s of sources) {
    const hit = pick(s.orders);
    if (hit) return hit;
  }
  return null;
}
