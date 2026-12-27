// Trendyol uçları: ürün listesini yenileme, sipariş listesi, kargo etiketi ve kargo
// firması değiştirme, özet. Auth: requireAuth + marketplace.manage (app.ts).

import { Router } from "express";

import { listTrendyolOrders } from "../../services/trendyol/orders.service.js";
import { syncTrendyolProducts } from "../../services/trendyol/channel-sync.service.js";
import { getOrderCargoLabel } from "../../services/trendyol/order-label.service.js";
import {
  changeOrderCargoProvider,
  getCargoChangeStatuses,
} from "../../services/trendyol/order-cargo.service.js";
import { getTrendyolInsights, parseInsightPeriod } from "../../services/trendyol/insights.service.js";
import { sendError } from "../middleware/response.js";
import { requireCan } from "../middleware/requireRole.js";

export const trendyolRouter = Router();

// GET /trendyol/insights?period=hafta|ay|gecen — Siparişler ekranının özet şeridi +
// detayları: satış, sana kalan (komisyon / kargo / KDV / kesintiler), en çok satanlar,
// ödemeler. SALT-OKUMA (sipariş snapshot'ı + cari hesap ekstresi). Finansal veri →
// ayrıca finance.read. marketplace_sync kapalıysa 409.
trendyolRouter.get("/insights", requireCan("finance.read"), async (req, res) => {
  try {
    const period = parseInsightPeriod(req.query.period);
    const data = await getTrendyolInsights(period);
    res.json({ data });
  } catch (err) {
    sendError(res, err);
  }
});

// POST /trendyol/products/sync — Trendyol onaylı ürünlerini (read-only) çekip
// channel_products snapshot'ına yazar. Manuel; poller yok. → { synced, pages, pruned }
trendyolRouter.post("/products/sync", async (_req, res) => {
  try {
    const data = await syncTrendyolProducts();
    res.json({ data });
  } catch (err) {
    sendError(res, err);
  }
});

// GET /trendyol/orders/list — Pazaryeri Siparişleri ekranı için zenginleştirilmiş
// (TY fotoğrafı + iç ürün eşleşmesi) sipariş listesi + sekme sayıları. SALT-OKUMA;
// stoğa DOKUNMAZ (order-sync defterinden bağımsız). marketplace_sync kapalıysa 409.
// query (opsiyonel): startDate, endDate (ms epoch), windowDays.
trendyolRouter.get("/orders/list", async (req, res) => {
  try {
    const toNum = (v: unknown): number | undefined => {
      const raw = Array.isArray(v) ? v[0] : v;
      if (raw === undefined || raw === null || raw === "") return undefined;
      const n = Number(raw);
      return Number.isFinite(n) ? n : undefined;
    };
    const force = req.query.force === "1" || req.query.force === "true";
    const data = await listTrendyolOrders({
      startDate: toNum(req.query.startDate),
      endDate: toNum(req.query.endDate),
      windowDays: toNum(req.query.windowDays),
      force,
    });
    res.json({ data });
  } catch (err) {
    sendError(res, err);
  }
});

// POST /trendyol/orders/label — Faz 2: kargo etiketi (Ortak Etiket) OLUŞTUR + getir.
// CANLI TY YAZMASI; marketplace_fulfillment kapalıysa 409. body: { cargoTrackingNumber,
// format?: "ZPL" | "PDF" (default ZPL) }. → { contentType, base64|text|json, format, … }
trendyolRouter.post("/orders/label", async (req, res) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const ctn = body.cargoTrackingNumber ? String(body.cargoTrackingNumber) : "";
    const format = body.format === "PDF" ? "PDF" : "ZPL";
    const data = await getOrderCargoLabel(ctn, format);
    res.json({ data });
  } catch (err) {
    sendError(res, err);
  }
});

// POST /trendyol/orders/cargo-provider — Faz 2: paketin kargo firmasını DEĞİŞTİR.
// CANLI TY YAZMASI; marketplace_fulfillment kapalıysa 409.
// body: { packageId, cargoProvider, orderNumber? } (cargoProvider = TY firma KODU,
// whitelist). → { packageId, cargoProvider, name, change } — change.status çoğunlukla
// "pending": TY değişikliği async uygular, teyit GET /orders/cargo-changes ile izlenir.
trendyolRouter.post("/orders/cargo-provider", async (req, res) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const data = await changeOrderCargoProvider({
      packageId: body.packageId ? String(body.packageId) : "",
      cargoProvider: body.cargoProvider ? String(body.cargoProvider) : "",
      orderNumber: body.orderNumber ? String(body.orderNumber) : null,
    });
    res.json({ data });
  } catch (err) {
    sendError(res, err);
  }
});

// GET /trendyol/orders/cargo-changes?packageIds=1,2[&check=1] — kargo firması
// değişikliklerinin durumu (pending | applied | unconfirmed) + en taze paket verisi.
// Salt-okuma; gerekirse siparişi TY'den hedefli yeniden çeker. check=1 → hemen kontrol.
// → [{ packageId, change, order }]
trendyolRouter.get("/orders/cargo-changes", async (req, res) => {
  try {
    const raw = req.query.packageIds;
    const packageIds = (Array.isArray(raw) ? raw.join(",") : String(raw ?? "")).split(",");
    const check = req.query.check === "1" || req.query.check === "true";
    const data = await getCargoChangeStatuses(packageIds, { check });
    res.json({ data });
  } catch (err) {
    sendError(res, err);
  }
});
