/**
 * SMOKE 58 — Stok ve fiyat gönderme + sonuç takibi
 *
 * Ağ YOK: iki mağaza da sahte (`fake`). Gerçek client'a hiç gidilmez.
 *
 * Senaryo:
 *   1. Ana anahtar kapalıyken hiçbir şey okunmaz, gönderilmez (409).
 *   2. Stok iki ilana birlikte gider; kabul → geri okununca "applied"; snapshot tazelenir.
 *   3. Ekrandakinden farklı anlık değer: gönderilmez, güncel değer döner.
 *   4. Zaten aynı olan değer gönderilmez (6 / 4 → 4: yalnız Trendyol).
 *   5. Bir mağaza reddederse öteki geçer; neden yazılır; kapatılır; yenisi gönderilince değişir.
 *   6. İstek 4xx → reddedildi; zaman aşımı → belirsiz, geri okuyarak anlaşılır.
 *   7. Sürerken ikinci gönderim 409; aynı anda iki "Kaydet"ten biri gider.
 *   8. 10 dakikada görünmezse "unconfirmed"; sonra görünürse yenilemede düzelir.
 *   9. Kurallar: TY %70, HB'nin kapattığı yönler, geçersiz değerler, değişmiş eşleşme.
 *  10. Mağaza okunamazsa hiçbir şey gönderilmez.
 *  11. Yazdıktan hemen sonra satış olursa (14 yazıldı, 13 okundu) uygulanmış sayılır.
 *  12. Mağaza yanıt biçimleri: TY'de üst düzey status yok, HB "Done" + fiyat kilidi.
 *
 * ÇALIŞTIRMA: cd backend && npx tsx scripts/smoke/58-marketplace-updates.ts
 */

import type { AddressInfo } from "node:net";

import { pool } from "../../src/db/connection.js";
import { createApp } from "../../src/server/app.js";
import { login, logout } from "../../src/services/auth.service.js";
import {
  StoreRejectedError,
  readHepsiburadaResult,
  readTrendyolResult,
  type ItemResult,
  type LiveListing,
  type StoreIo,
  type UpdateKind,
} from "../../src/services/marketplace-store-io.js";
import { getMarketplaceProducts, refreshMarketplaceProducts } from "../../src/services/marketplace-products.service.js";
import {
  checkPendingUpdates,
  dismissUpdate,
  isApplied,
  sendMarketplaceChanges,
  type StoreChannel,
} from "../../src/services/marketplace-updates.service.js";
import { section, step, abort, assert, assertEqual, assertRejects, closePool, getActorUserId, seedAdminUser } from "./_shared.js";

const P = "S58-";
const T = P + "ty";
const H = P + "hb";
const T2 = P + "ty-yalniz";

type Sent = { kind: UpdateKind; rows: Array<{ id: string; value: number; listPrice?: number | null }> };

/** Bellekte duran sahte mağaza. `mode` gönderilenin akıbetini belirler. */
function fakeStore(listings: Record<string, LiveListing>) {
  const store = {
    listings,
    sent: [] as Sent[],
    reads: 0,
    mode: "ok" as "ok" | "slow" | "reject" | "http400" | "timeout" | "timeout-applied" | "down",
    reason: "Ürün incelemede.",
    last: null as Sent | null,
    apply(s: Sent) {
      for (const r of s.rows) {
        const l = listings[r.id]!;
        if (s.kind === "stock") l.stock = r.value; else { l.price = r.value; if (r.listPrice != null) l.listPrice = Math.max(r.listPrice, r.value); }
      }
    },
    io: null as unknown as StoreIo,
  };
  store.io = {
    async read(ids) {
      store.reads += 1;
      if (store.mode === "down") throw new Error("HTTP 503");
      return new Map(ids.filter((id) => listings[id]).map((id) => [id, { ...listings[id]! }]));
    },
    async send(kind, rows) {
      if (store.mode === "http400") throw new StoreRejectedError("İstek kabul edilmedi.");
      const s = { kind, rows };
      store.sent.push(s);
      store.last = s;
      if (store.mode === "timeout") throw new Error("timeout");
      if (store.mode === "timeout-applied") { store.apply(s); throw new Error("timeout"); }
      if (store.mode === "ok") store.apply(s);
      return `batch-${store.sent.length}`;
    },
    async result(_kind, _batch, ids) {
      const verdict: ItemResult = store.mode === "reject" ? { verdict: "rejected", reason: store.reason }
        : store.mode === "slow" ? { verdict: "pending", reason: null } : { verdict: "accepted", reason: null };
      return new Map(ids.map((id) => [id, verdict]));
    },
  };
  return store;
}

async function run(): Promise<void> {
  const saved = (await pool.query("SELECT marketplace_sync_enabled s, marketplace_edit_enabled e FROM studio_settings WHERE id = 1")).rows[0];
  const actor = (await getActorUserId()) ?? 1;
  const clean = async () => {
    await pool.query("DELETE FROM marketplace_updates WHERE external_id LIKE $1", [P + "%"]);
    await pool.query("DELETE FROM marketplace_links WHERE trendyol_id LIKE $1", [P + "%"]);
    await pool.query("DELETE FROM channel_products WHERE external_id LIKE $1", [P + "%"]);
  };
  const ty = fakeStore({ [T]: { stock: 6, price: 349, listPrice: 399 }, [T2]: { stock: 3, price: 100, listPrice: 100 } });
  const hb = fakeStore({ [H]: { stock: 4, price: 389 } });
  const io: Record<StoreChannel, StoreIo> = { trendyol: ty.io, hepsiburada: hb.io };
  const later = (ms: number) => ({ io, now: () => new Date(Date.now() + ms) });
  const send = (...items: unknown[]) => sendMarketplaceChanges(items, actor, { io });
  const seen = () => ({
    trendyol: { stock: ty.listings[T]!.stock, price: ty.listings[T]!.price },
    hepsiburada: { stock: hb.listings[H]!.stock, price: hb.listings[H]!.price },
  });
  const pair = (o: object) => ({ trendyolId: T, hepsiburadaId: H, seen: seen(), ...o });
  const status = async (channel: StoreChannel, kind: UpdateKind) => {
    const u = (await getMarketplaceProducts()).updates.find((x) => x.listingId.startsWith(P) && x.channel === channel && x.kind === kind);
    return u ? `${u.status}${u.reason ? `: ${u.reason}` : ""}` : "yok";
  };
  const reset = async () => {
    await pool.query("DELETE FROM marketplace_updates WHERE external_id LIKE $1", [P + "%"]);
    Object.assign(ty.listings[T]!, { stock: 6, price: 349, listPrice: 399 });
    Object.assign(hb.listings[H]!, { stock: 4, price: 389, noPriceIncrease: false, noPriceDecrease: false, noStockDecrease: false });
    ty.mode = "ok"; hb.mode = "ok"; ty.sent = []; hb.sent = [];
  };
  let token: string | null = null;
  let server: ReturnType<ReturnType<typeof createApp>["listen"]> | null = null;

  try {
    section("SMOKE 58 — Stok ve fiyat gönderme");
    await clean();
    await pool.query("UPDATE studio_settings SET marketplace_sync_enabled = true, marketplace_edit_enabled = false WHERE id = 1");
    await pool.query(
      `INSERT INTO channel_products (channel, external_id, title, quantity, sale_price, list_price, on_sale, archived)
       VALUES ('trendyol', $1, 'S58', 6, 349, 399, true, false), ('trendyol', $3, 'S58 tek', 3, 100, 100, true, false),
              ('hepsiburada', $2, 'S58', 4, 389, NULL, true, false)`,
      [T, H, T2],
    );
    await pool.query("INSERT INTO marketplace_links (trendyol_id, hepsiburada_id) VALUES ($1, $2)", [T, H]);

    step("1. Ana anahtar kapalı");
    await assertRejects(() => send(pair({ stock: 14 })), "MARKETPLACE_EDIT_DISABLED", "gönderme kapalıyken");
    assertEqual(ty.reads + hb.reads + ty.sent.length + hb.sent.length, 0, "mağazalara hiç gidilmedi");
    assertEqual((await getMarketplaceProducts()).editable, false, "ekran 'yalnız göster' bilir");
    const admin = seedAdminUser();
    if (!admin) abort("BOOTSTRAP_ADMINS bulunamadı");
    token = await login(admin.username, admin.password);
    server = createApp().listen(0);
    await new Promise((r) => server!.once("listening", r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/marketplace-products/changes`;
    const http = await fetch(url, { method: "POST", headers: { cookie: `session=${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ items: [pair({ stock: 14 })] }) });
    assertEqual(http.status, 409, "HTTP ucu da 409");
    await pool.query("UPDATE studio_settings SET marketplace_edit_enabled = true WHERE id = 1");

    step("2. Stok iki mağazaya, fiyat yalnız istenene");
    const r1 = await send(pair({ stock: 14, prices: { trendyol: 329.9 } }));
    assertEqual(r1.status, "sent", "gönderildi");
    assertEqual(ty.sent.map((s) => `${s.kind}:${s.rows[0]!.value}`).sort().join(" "), "price:329.9 stock:14", "Trendyol'a stok ve fiyat ayrı istek");
    assertEqual(hb.sent.map((s) => `${s.kind}:${s.rows[0]!.value}`).join(" "), "stock:14", "Hepsiburada'ya yalnız stok");
    assertEqual(ty.sent.find((s) => s.kind === "price")!.rows[0]!.listPrice, 399, "üstü çizili fiyat olduğu gibi gider");
    assertEqual(await status("trendyol", "stock"), "pending", "kabul edilse de önce 'sürüyor'");
    assertEqual(await checkPendingUpdates(later(3000)), 0, "hepsi sonuçlandı");
    assertEqual(await status("trendyol", "price"), "applied", "geri okununca güncellendi");
    assertEqual(await status("hepsiburada", "stock"), "applied", "Hepsiburada güncellendi");
    const snap = (await getMarketplaceProducts()).listings.filter((l) => l.id === T || l.id === H).map((l) => l.stock).join();
    assertEqual(snap, "14,14", "liste de yeni stoğu gösterir");

    step("3. O arada değişmiş değer");
    await reset();
    const stale = pair({ stock: 14 });
    ty.listings[T]!.stock = 5; // bir satış oldu
    const r3 = await send(stale);
    assert(r3.status === "changed" && r3.changed.length === 1 && r3.changed[0]!.seen === 6 && r3.changed[0]!.now === 5, "güncel değer döndü");
    assertEqual(ty.sent.length + hb.sent.length, 0, "hiçbir şey gönderilmedi");
    assertEqual((await send(pair({ stock: 14 }))).status, "sent", "yeni değer görülünce gider");

    step("4. Aynı olan gönderilmez");
    await reset();
    await send(pair({ stock: 4 }));
    assertEqual(`${ty.sent.length}/${hb.sent.length}`, "1/0", "yalnız farklı olan mağazaya");
    await checkPendingUpdates(later(3000));
    const none = await send(pair({ stock: 4 }));
    assert(none.status === "sent" && none.updates.length === 0, "ikisi de aynıysa gönderim yok");

    step("5. Bir mağaza reddederse");
    await reset();
    ty.mode = "reject";
    await send(pair({ stock: 9, prices: { hepsiburada: 379 } }));
    await checkPendingUpdates(later(3000));
    assertEqual(await status("trendyol", "stock"), "rejected: Ürün incelemede.", "neden yazıldı");
    assertEqual(await status("hepsiburada", "stock"), "applied", "öteki mağaza geçti");
    const bad = (await getMarketplaceProducts()).updates.find((u) => u.status === "rejected" && u.listingId === T)!;
    await dismissUpdate(bad.id);
    assertEqual(await status("trendyol", "stock"), "yok", "uyarı kapatıldı");
    ty.mode = "ok";
    await send(pair({ stock: 9 }));
    await checkPendingUpdates(later(3000));
    assertEqual(await status("trendyol", "stock"), "applied", "yeniden gönderince oldu");

    step("6. 4xx ve zaman aşımı");
    await reset();
    ty.mode = "http400"; hb.mode = "timeout-applied";
    await send(pair({ stock: 8 }));
    assertEqual(await status("trendyol", "stock"), "rejected: İstek kabul edilmedi.", "4xx → hemen reddedildi");
    assertEqual(await status("hepsiburada", "stock"), "pending", "zaman aşımı 'reddedildi' sayılmaz");
    await checkPendingUpdates(later(3000));
    assertEqual(await status("hepsiburada", "stock"), "applied", "geri okuyunca uygulanmış");
    assertEqual(hb.sent.length, 1, "kendiliğinden ikinci kez gönderilmedi");

    step("7. Sürerken ikinci gönderim");
    await reset();
    ty.mode = "slow"; hb.mode = "slow";
    await send(pair({ stock: 8 }));
    await assertRejects(() => send(pair({ stock: 9 })), "MARKETPLACE_UPDATE_BUSY", "stok sürerken stok");
    assertEqual((await send(pair({ prices: { trendyol: 359 } }))).status, "sent", "fiyat ayrı, gidebilir");
    await reset();
    ty.mode = "slow"; hb.mode = "slow";
    const race = await Promise.allSettled([send(pair({ stock: 8 })), send(pair({ stock: 8 }))]);
    assertEqual(race.filter((r) => r.status === "fulfilled").length, 1, "aynı anda iki kayıttan biri");
    assertEqual(ty.sent.length, 1, "mağazaya tek istek");

    step("8. Yansımayan değer");
    assertEqual(await checkPendingUpdates(later(60_000)), 2, "1 dakikada hâlâ sürüyor");
    await checkPendingUpdates(later(11 * 60_000));
    assertEqual(await status("trendyol", "stock"), "unconfirmed", "10 dakika sonra 'yansımadı'");
    ty.mode = "ok"; ty.listings[T]!.stock = 8;
    await pool.query("UPDATE channel_products SET quantity = 8 WHERE external_id = $1", [T]);
    await refreshMarketplaceProducts({ isConfigured: () => true, trendyol: async () => null, hepsiburada: async () => null });
    assertEqual(await status("trendyol", "stock"), "applied", "sonradan görünürse düzelir");
    hb.mode = "ok"; hb.sent = [];
    await send({ ...pair({ stock: hb.listings[H]!.stock }), seen: seen() }).catch(() => undefined);
    assertEqual(hb.sent.length, 1, "akıbeti belirsiz değer, aynı görünse de yeniden gönderilir");

    step("9. Kurallar");
    await reset();
    const priceTo = (channel: StoreChannel, v: unknown) => send(pair({ prices: { [channel]: v } }));
    await assertRejects(() => priceTo("trendyol", 100), "MARKETPLACE_NOT_ALLOWED", "Trendyol'da %71 indirim");
    hb.listings[H]!.noPriceIncrease = true;
    await assertRejects(() => priceTo("hepsiburada", 390), "MARKETPLACE_NOT_ALLOWED", "HB artırmaya kapalı");
    assertEqual((await priceTo("hepsiburada", 380)).status, "sent", "düşürme serbest");
    hb.listings[H]!.noStockDecrease = true;
    await assertRejects(() => send(pair({ stock: 3 })), "MARKETPLACE_NOT_ALLOWED", "HB stok azaltmaya kapalı");
    for (const [v, label] of [[0, "sıfır"], [-5, "eksi"], ["12", "metin"], [Number.NaN, "NaN"]] as const) {
      await assertRejects(() => priceTo("trendyol", v), "VALIDATION_ERROR", `fiyat ${label}`);
    }
    await assertRejects(() => send(pair({ stock: 1.5 })), "VALIDATION_ERROR", "kesirli stok");
    await assertRejects(() => send(pair({ stock: 20_001 })), "VALIDATION_ERROR", "çok büyük stok");
    await assertRejects(() => send(), "VALIDATION_ERROR", "boş istek");
    await assertRejects(() => send(pair({ stock: 5 }), pair({ stock: 6 })), "VALIDATION_ERROR", "aynı ilan iki kez");
    await assertRejects(() => send({ trendyolId: T, seen: seen(), stock: 5 }), "MARKETPLACE_LINK_CONFLICT", "eşi varken tek mağazaya stok");
    await assertRejects(() => send({ trendyolId: T2, hepsiburadaId: H, seen: {}, stock: 5 }), "MARKETPLACE_LINK_CONFLICT", "ekrandaki eşleşme artık yok");
    assertEqual((await send({ trendyolId: T2, seen: { trendyol: { stock: 3, price: 100 } }, stock: 5, prices: { trendyol: 120 } })).status, "sent", "tek mağazalı ürün");
    assertEqual(ty.sent.find((s) => s.kind === "price" && s.rows[0]!.id === T2)!.rows[0]!.listPrice, 100, "liste fiyatı bilgisi iletildi");

    step("10. Mağaza okunamazsa");
    await reset();
    hb.mode = "down";
    await assertRejects(() => send(pair({ stock: 9 })), "MARKETPLACE_READ_FAILED", "biri okunamıyor");
    assertEqual(ty.sent.length + hb.sent.length, 0, "öteki mağazaya da gönderilmedi");
    assertEqual((await priceTo("trendyol", 339)).status, "sent", "yalnız Trendyol fiyatı HB'yi beklemez");

    step("11. Yazdıktan hemen sonra satış");
    assertEqual(isApplied("stock", 9, 14, 13, true), true, "9 → 14, okunan 13");
    assertEqual(isApplied("stock", 5, 14, 4, true), false, "5 → 14, okunan 4 (henüz eski)");
    assertEqual(isApplied("stock", 9, 14, 13, false), false, "mağaza kabul etmeden sayılmaz");
    assertEqual(isApplied("price", 349, 329, 330, true), false, "fiyatta yaklaşık yok");

    step("12. Mağaza yanıt biçimleri");
    const tr = readTrendyolResult({ items: [
      { requestItem: { barcode: "a" }, status: "SUCCESS", failureReasons: [] },
      { requestItem: { barcode: "b" }, status: "FAILED", failureReasons: [{ message: "Kampanyada" }] },
      { requestItem: { barcode: "c" }, status: "PROCESSING" },
    ] }, ["a", "b", "c", "d"]);
    assertEqual([..."abcd"].map((k) => tr.get(k)!.verdict).join(), "accepted,rejected,pending,pending", "TY: üst düzey status olmadan kalem kalem");
    assertEqual(tr.get("b")!.reason, "Kampanyada", "TY nedeni");
    const done = readHepsiburadaResult({ status: "Done", errors: [{ hepsiburadaSku: "a", errors: ["DiscountedListingPriceIncrease"] }], priceValidations: [{ hepsiburadaSku: "b", type: "MinLock", minPrice: 899.8, maxPrice: 13767 }] }, ["a", "b", "c"]);
    assertEqual([..."abc"].map((k) => done.get(k)!.verdict).join(), "rejected,rejected,accepted", "HB: 'Done' tek başına başarı değil");
    assert(done.get("a")!.reason!.includes("indirimdeyken"), "HB hata kodu Türkçe");
    assert(done.get("b")!.reason!.includes("₺899,80 ile ₺13.767"), "HB kilidi aralığı söyler");
    assertEqual(readHepsiburadaResult({ status: "Ready" }, ["a"]).get("a")!.verdict, "pending", "HB: Ready sürüyor");
  } finally {
    server?.close();
    if (token) await logout(token).catch(() => undefined);
    await clean();
    await pool.query("UPDATE studio_settings SET marketplace_sync_enabled = $1, marketplace_edit_enabled = $2 WHERE id = 1", [saved?.s ?? false, saved?.e ?? false]);
    await closePool();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
