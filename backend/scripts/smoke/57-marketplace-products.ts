/**
 * SMOKE 57 — Stok ve fiyat: Hepsiburada ilan snapshot'ı + elle eşleştirme
 *
 * Ağ YOK: iki mağazanın yanıtları sahte fonksiyonlarla enjekte edilir.
 *
 * Senaryo:
 *   1. Trendyol senkronu renk/beden, stok kodu ve kilit bilgisini yazar.
 *   2. Hepsiburada senkronu ilan + katalogu birleştirir; katalogda olmayan ilan adsız kalır.
 *   3. Katalog okunamazsa ilanlar yine yazılır, bilinen adlar korunur.
 *   4. Boş liste mevcut listeyi silmez; eksik liste eskileri silmez; tam liste düşen ilanı siler.
 *   5. Eşleştirme: olur, aynı çift ikinci kez zararsız, başka eşe bağlanamaz, olmayan ilan 404.
 *   6. "Yalnız burada" işareti: konur, eşleşince kalkar, eşleşmiş ilana konamaz.
 *   7. Eşleştirme ve kaldırma stok/fiyata dokunmaz; bağ, ilan listeden düşse de durur.
 *   8. Yenileme: bir mağaza düşerse diğeri yenilenir; aynı anda iki istek tek okuma yapar.
 *   9. HB fotoğrafları geçmiş siparişten bulunur, senkronda korunur, boşuna tekrar aranmaz.
 *  10. HTTP uçları: oturumsuz 401, eşleştir / işaretle / kaldır, eski /mapping yok,
 *      pazaryeri kapalıysa 409. (Asistan kapısı: smoke 38.)
 *
 * ÇALIŞTIRMA: cd backend && npx tsx scripts/smoke/57-marketplace-products.ts
 */

import type { AddressInfo } from "node:net";

import { pool } from "../../src/db/connection.js";
import { createApp } from "../../src/server/app.js";
import { login, logout } from "../../src/services/auth.service.js";
import { fillHepsiburadaPhotos, resetListingPhotoLookup } from "../../src/services/hepsiburada/listing-photos.service.js";
import { hepsiburadaVariantLabel, syncHepsiburadaListings } from "../../src/services/hepsiburada/listing-sync.service.js";
import type { HepsiburadaCatalogProduct, HepsiburadaListing } from "../../src/services/hepsiburada/client.js";
import {
  getMarketplaceProducts,
  linkListings,
  refreshMarketplaceProducts,
  setSingleStore,
  unlinkListings,
} from "../../src/services/marketplace-products.service.js";
import { syncTrendyolProducts, trendyolVariantLabel } from "../../src/services/trendyol/channel-sync.service.js";
import type { TrendyolProductsResponse } from "../../src/services/trendyol/client.js";
import { section, step, abort, assert, assertEqual, assertRejects, closePool, getActorUserId, seedAdminUser } from "./_shared.js";

const P = "S57-";
const color = (v: string) => [{ attributeId: 47, attributeName: "Renk", attributeValue: v }];

const TY: TrendyolProductsResponse = {
  totalPages: 1,
  content: [
    {
      productMainId: P + "LOTUS", title: "Lotus Buhurdanlık", attributes: color("Siyah"),
      images: [{ url: "https://cdn.dsmcdn.com/ty1/siyah.jpg" }],
      variants: [{ barcode: P + "ty-siyah", stockCode: "BUH-SIY", onSale: true, archived: false, locked: false, productUrl: "https://www.trendyol.com/x/lotus-p-1", stock: { quantity: 9 }, price: { salePrice: 349, listPrice: 399 } }],
    },
    {
      productMainId: P + "LOTUS", title: "Lotus Buhurdanlık", attributes: color("Sarı"),
      images: [{ url: "https://evil.example.com/a.jpg" }],
      variants: [{ barcode: P + "ty-sari", stockCode: "BUH-SAR", onSale: false, archived: false, locked: true, lockReason: "Fiyat hatası", stock: { quantity: 6 }, price: { salePrice: 349, listPrice: 349 } }],
    },
    {
      productMainId: P + "ESKI", title: "Eski ürün",
      variants: [{ barcode: P + "ty-eski", onSale: false, archived: true, stock: { quantity: 0 }, price: { salePrice: 10, listPrice: 10 } }],
    },
  ],
};

const HB_LISTINGS: HepsiburadaListing[] = [
  { hepsiburadaSku: P + "HB-SIYAH", merchantSku: "BUH-SIY-01", price: 389, availableStock: 4, isSalable: true },
  { hepsiburadaSku: P + "HB-SARI", merchantSku: "BUH-SAR-01", price: 389.9, availableStock: 5, isSalable: false },
  { hepsiburadaSku: P + "HB-ADSIZ", merchantSku: "HEM-1", price: 139, availableStock: 3, isSalable: true, isLocked: true, lockReasons: ["MinLock"] },
];
const attr = (v: string) => [{ name: "renk_variant_property", value: v, mandatory: false }];
const HB_CATALOG: HepsiburadaCatalogProduct[] = [
  { hbSku: P + "HB-SIYAH", barcode: P + "TY-SIYAH", variantGroupId: P + "OKY-BUH", productName: "Lotus  Buhurdanlık", variantTypeAttributes: attr("Siyah") },
  { hbSku: P + "HB-SARI", barcode: "baska", variantGroupId: P + "OKY-BUH", productName: "Lotus Buhurdanlık", variantTypeAttributes: attr("Sarı") },
];

async function run(): Promise<void> {
  const savedFlag = (await pool.query("SELECT marketplace_sync_enabled FROM studio_settings WHERE id = 1")).rows[0];
  const actor = (await getActorUserId()) ?? 1;
  const clean = async () => {
    await pool.query("DELETE FROM channel_products WHERE external_id LIKE $1", [P + "%"]);
    await pool.query("DELETE FROM marketplace_links WHERE trendyol_id LIKE $1", [P + "%"]);
    await pool.query("DELETE FROM marketplace_singles WHERE external_id LIKE $1", [P + "%"]);
  };
  const hbPages = (rows: HepsiburadaListing[], total = rows.length) => async () => ({ totalCount: total, listings: rows });
  const catalog = async () => ({ last: true, data: HB_CATALOG });
  const mine = async () => {
    const d = await getMarketplaceProducts();
    return {
      listings: d.listings.filter((l) => l.id.startsWith(P)),
      links: d.links.filter((l) => l.trendyolId.startsWith(P)),
      singles: d.singles.filter((s) => s.id.startsWith(P)),
    };
  };
  let token: string | null = null;
  let server: ReturnType<ReturnType<typeof createApp>["listen"]> | null = null;

  try {
    section("SMOKE 57 — Stok ve fiyat");
    await clean();
    await pool.query("UPDATE studio_settings SET marketplace_sync_enabled = true WHERE id = 1");

    step("1. Trendyol: renk, stok kodu, kilit");
    await syncTrendyolProducts({ fetchPage: async () => TY });
    let d = await mine();
    const black = d.listings.find((l) => l.id === P + "ty-siyah")!;
    assertEqual(black.variant, "Siyah", "renk ürün düzeyinden okundu");
    assertEqual(black.stockCode, "BUH-SIY", "stok kodu");
    assertEqual(black.price, 349, "satış fiyatı sayı");
    assertEqual(black.closed, false, "satışta");
    const yellow = d.listings.find((l) => l.id === P + "ty-sari")!;
    assert(yellow.closed && yellow.locked && yellow.lockReason === "Fiyat hatası", "kilitli ilan kapalı görünür, neden durur");
    assertEqual(yellow.imageUrl, null, "yabancı görsel adresi düşürülür");
    assert(!d.listings.some((l) => l.id === P + "ty-eski"), "arşivlenmiş ilan listede yok");
    assertEqual(trendyolVariantLabel(color("Siyah"), [{ attributeName: "Beden", attributeValue: "M" }]).name, "Siyah, M", "renk + beden birlikte");
    assertEqual(trendyolVariantLabel([], [{ attributeName: "Beden", attributeValue: "Tek Ebat" }]).name, null, "'Tek Ebat' seçenek sayılmaz");

    step("2. Hepsiburada: ilan + katalog");
    const r1 = await syncHepsiburadaListings({ fetchListings: hbPages(HB_LISTINGS), fetchCatalog: catalog });
    assertEqual(r1.synced, 3, "3 ilan yazıldı");
    d = await mine();
    const hbBlack = d.listings.find((l) => l.id === P + "HB-SIYAH")!;
    assertEqual(hbBlack.title, "Lotus Buhurdanlık", "ad katalogdan (fazla boşluk temizlenir)");
    assertEqual(`${hbBlack.variant}/${hbBlack.variantType}`, "Siyah/renk", "renk katalogdan");
    assertEqual(hbBlack.group, P + "OKY-BUH", "varyant grubu");
    assertEqual(hbBlack.url, `https://www.hepsiburada.com/urun-p-${P}HB-SIYAH`, "HB ilan adresi SKU'dan kurulur");
    assertEqual(d.listings.find((l) => l.id === P + "HB-SARI")!.closed, true, "stoklu ama satışa kapalı ilan");
    const nameless = d.listings.find((l) => l.id === P + "HB-ADSIZ")!;
    assert(nameless.title === null && nameless.stockCode === "HEM-1", "katalogda olmayan ilan adsız, stok kodu var");
    assert(nameless.locked && nameless.lockReason === "MinLock", "HB kilidi ve nedeni");
    assertEqual(hepsiburadaVariantLabel([{ name: "secenek_variant_property", value: "Renk" }, { name: "00001STC", value: "20 ml" }]).name, "20 ml", "anlamsız seçenek değeri atlanır");

    step("3. Katalog okunamazsa adlar korunur");
    const r2 = await syncHepsiburadaListings({
      fetchListings: hbPages(HB_LISTINGS.map((l) => ({ ...l, availableStock: 7 }))),
      fetchCatalog: async () => { throw new Error("HTTP 503"); },
    });
    assert(r2.catalogError !== null, "katalog hatası bildirildi");
    d = await mine();
    const again = d.listings.find((l) => l.id === P + "HB-SIYAH")!;
    assertEqual(`${again.title}/${again.stock}`, "Lotus Buhurdanlık/7", "ad korundu, stok tazelendi");

    step("4. Boş ve eksik liste silmez, tam liste düşeni siler");
    let threw = false;
    try { await syncHepsiburadaListings({ fetchListings: hbPages([]), fetchCatalog: catalog }); } catch { threw = true; }
    assert(threw, "boş liste reddedildi");
    assertEqual((await mine()).listings.filter((l) => l.channel === "hepsiburada").length, 3, "ilanlar duruyor");
    let calls = 0;
    await syncHepsiburadaListings({
      fetchListings: async () => { calls += 1; return { totalCount: 3, listings: calls === 1 ? HB_LISTINGS.slice(0, 2) : [] }; },
      fetchCatalog: catalog,
    });
    assertEqual((await mine()).listings.filter((l) => l.channel === "hepsiburada").length, 3, "eksik gelen liste eskiyi silmedi");

    step("5. Eşleştirme");
    const pair = { trendyolId: P + "ty-siyah", hepsiburadaId: P + "HB-SIYAH" };
    const link = await linkListings(pair, actor);
    assertEqual((await linkListings(pair, actor)).id, link.id, "aynı çift ikinci kez → aynı bağ");
    await assertRejects(() => linkListings({ ...pair, hepsiburadaId: P + "HB-SARI" }, actor), "MARKETPLACE_LINK_CONFLICT", "eşi olan Trendyol ilanı ikinci eşe bağlanamaz");
    await assertRejects(() => linkListings({ ...pair, trendyolId: P + "ty-sari" }, actor), "MARKETPLACE_LINK_CONFLICT", "eşi olan Hepsiburada ilanı ikinci eşe bağlanamaz");
    await assertRejects(() => linkListings({ ...pair, trendyolId: P + "yok" }, actor), "MARKETPLACE_LISTING_NOT_FOUND", "olmayan ilan");
    const race = await Promise.allSettled([
      linkListings({ trendyolId: P + "ty-sari", hepsiburadaId: P + "HB-SARI" }, actor),
      linkListings({ trendyolId: P + "ty-sari", hepsiburadaId: P + "HB-ADSIZ" }, actor),
    ]);
    assertEqual(race.filter((r) => r.status === "fulfilled").length, 1, "yarışan iki istekten yalnız biri olur");
    for (const l of (await mine()).links) if (l.trendyolId === P + "ty-sari") await unlinkListings(l.id);

    step("6. Yalnız burada");
    await setSingleStore({ channel: "trendyol", id: P + "ty-sari", single: true }, actor);
    assertEqual((await mine()).singles.length, 1, "işaret kondu");
    await assertRejects(() => setSingleStore({ channel: "trendyol", id: P + "ty-siyah", single: true }, actor), "MARKETPLACE_LINK_CONFLICT", "eşleşmiş ilana konamaz");
    const second = await linkListings({ trendyolId: P + "ty-sari", hepsiburadaId: P + "HB-SARI" }, actor);
    assertEqual((await mine()).singles.length, 0, "eşleşince işaret kalkar");
    await unlinkListings(second.id);
    await unlinkListings(second.id);
    assertEqual((await mine()).links.length, 1, "kaldırma iki kez çağrılabilir");

    step("7. Stok ve fiyat değişmez, bağ kalıcıdır");
    d = await mine();
    const ty = d.listings.find((l) => l.id === P + "ty-siyah")!;
    const hb = d.listings.find((l) => l.id === P + "HB-SIYAH")!;
    assertEqual(`${ty.stock}/${ty.price} ${hb.stock}/${hb.price}`, "9/349 4/389", "iki mağazanın rakamları olduğu gibi");
    await syncHepsiburadaListings({ fetchListings: hbPages(HB_LISTINGS.slice(1)), fetchCatalog: catalog });
    d = await mine();
    assert(!d.listings.some((l) => l.id === P + "HB-SIYAH") && d.links.length === 1, "ilan düştü, bağ duruyor");
    await syncHepsiburadaListings({ fetchListings: hbPages(HB_LISTINGS), fetchCatalog: catalog });

    step("8. Yenileme");
    let tyReads = 0;
    const deps = {
      isConfigured: () => true,
      trendyol: async () => { tyReads += 1; await new Promise((r) => setTimeout(r, 30)); },
      hepsiburada: async () => { throw new Error("HTTP 500"); },
    };
    const [a, b] = await Promise.all([refreshMarketplaceProducts(deps), refreshMarketplaceProducts(deps)]);
    assertEqual(a.failed.join(), "hepsiburada", "düşen mağaza bildirilir");
    assertEqual(b.failed.join(), "hepsiburada", "ikinci istek aynı sonucu alır");
    assertEqual(tyReads, 1, "aynı anda iki istek tek okuma");

    step("9. Hepsiburada fotoğrafları");
    const photo = (n: string) => `https://productimages.hepsiburada.net/s/777/{size}/${n}.jpg`;
    let windows = 0;
    const asked: string[] = [];
    const photoDeps = {
      fetchSales: async (p: { from: string; to: string; offset: number }) => {
        windows += 1;
        if ((Date.parse(p.to) - Date.parse(p.from)) / 86_400_000 > 30) throw new Error("aralık 1 aydan uzun");
        return [
          { sku: P + "HB-SIYAH", orderNumber: "S1" },
          { sku: P + "HB-SARI", orderNumber: "S1" },
          { sku: P + "HB-ADSIZ", orderNumber: "S2" },
        ];
      },
      fetchOrderLines: async (order: string) => {
        asked.push(order);
        return order === "S1"
          ? [{ sku: P + "HB-SIYAH", productImageUrlFormat: photo("siyah") }, { sku: P + "HB-SARI", productImageUrlFormat: photo("sari") }]
          : [{ sku: P + "HB-ADSIZ", productImageUrlFormat: "https://evil.example.com/{size}/a.jpg" }];
      },
    };
    resetListingPhotoLookup();
    const p1 = await fillHepsiburadaPhotos(photoDeps);
    assertEqual(p1.found, 2, "iki ilanın fotoğrafı bulundu");
    assertEqual(asked.sort().join(), "S1,S2", "ortak sipariş bir kez soruldu");
    const photoOf = async (id: string) => (await mine()).listings.find((l) => l.id === P + id)!.imageUrl;
    assertEqual(await photoOf("HB-SIYAH"), "https://productimages.hepsiburada.net/s/777/500/siyah.jpg", "adres 500'lük boyla döner");
    assertEqual(await photoOf("HB-ADSIZ"), null, "yabancı adres alınmaz");
    await syncHepsiburadaListings({ fetchListings: hbPages(HB_LISTINGS), fetchCatalog: catalog });
    assert((await photoOf("HB-SARI")) !== null, "ilan senkronu fotoğrafı silmez");
    windows = 0;
    assertEqual((await fillHepsiburadaPhotos(photoDeps)).skipped, true, "aynı gün yeniden aranmaz");
    assertEqual(windows, 0, "mağazaya istek gitmedi");
    resetListingPhotoLookup();
    const down = await fillHepsiburadaPhotos({ ...photoDeps, fetchSales: async () => { throw new Error("HTTP 500"); } });
    assertEqual(down.found, 0, "mağaza okunamazsa hata yutulur");
    assertEqual((await fillHepsiburadaPhotos(photoDeps)).skipped, false, "başarısız arama sonraki yenilemede tekrarlanır");

    step("10. HTTP uçları");
    const admin = seedAdminUser();
    if (!admin) abort("BOOTSTRAP_ADMINS bulunamadı");
    token = await login(admin.username, admin.password);
    assert(!!token, "oturum açıldı");
    server = createApp().listen(0);
    await new Promise((r) => server!.once("listening", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const call = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(base + path, {
        method,
        headers: { cookie: `session=${token}`, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json().catch(() => null)) as any };
    };
    assertEqual((await fetch(`${base}/marketplace-products`)).status, 401, "oturumsuz 401");
    assertEqual((await call("GET", "/marketplace-products")).status, 200, "liste 200");
    const made = await call("POST", "/marketplace-products/links", { trendyolId: P + "ty-sari", hepsiburadaId: P + "HB-SARI" });
    assertEqual(made.status, 201, "eşleştirme 201");
    assertEqual((await call("POST", "/marketplace-products/links", { trendyolId: P + "ty-sari" })).status, 400, "eksik gövde 400");
    assertEqual((await call("DELETE", `/marketplace-products/links/${made.json.data.id}`)).status, 200, "kaldırma 200");
    const single = await call("POST", "/marketplace-products/singles", { channel: "hepsiburada", id: P + "HB-ADSIZ", single: true });
    assertEqual(single.json?.data?.single, true, "işaret 200");
    assertEqual((await call("GET", "/mapping")).status, 404, "eski /mapping kalktı");
    await pool.query("UPDATE studio_settings SET marketplace_sync_enabled = false WHERE id = 1");
    assertEqual((await call("GET", "/marketplace-products")).status, 409, "pazaryeri kapalıyken 409");
  } finally {
    server?.close();
    if (token) await logout(token).catch(() => undefined);
    await clean();
    await pool.query("UPDATE studio_settings SET marketplace_sync_enabled = $1 WHERE id = 1", [savedFlag?.marketplace_sync_enabled ?? false]);
    await closePool();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
