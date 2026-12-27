// "Stok ve fiyat" ekranı (mobil). requireAuth + marketplace.manage (app.ts'te bağlanır).
// Mağazaya YAZAN tek uç POST /changes; Ayarlar → Pazaryeri → "Stok ve fiyat gönderme"
// kapalıyken 409 döner. /refresh yalnız okur, eşleştirme yalnız bizde durur.

import { Router } from "express";

import {
  getMarketplaceProducts,
  linkListings,
  refreshMarketplaceProducts,
  setSingleStore,
  unlinkListings,
} from "../../services/marketplace-products.service.js";
import { dismissUpdate, sendMarketplaceChanges } from "../../services/marketplace-updates.service.js";
import { parseId, sendError } from "../middleware/response.js";

export const marketplaceProductsRouter = Router();

// GET /marketplace-products → { editable, stores, listings, links, singles, updates }
marketplaceProductsRouter.get("/", async (_req, res) => {
  try {
    res.json({ data: await getMarketplaceProducts() });
  } catch (err) {
    sendError(res, err);
  }
});

// POST /marketplace-products/refresh → { failed: ["trendyol"?, "hepsiburada"?] }
marketplaceProductsRouter.post("/refresh", async (_req, res) => {
  try {
    res.json({ data: await refreshMarketplaceProducts() });
  } catch (err) {
    sendError(res, err);
  }
});

// POST /marketplace-products/changes — CANLI YAZMA.
// body: { items: [{ trendyolId?, hepsiburadaId?, stock?, prices?: { trendyol?, hepsiburada? },
//                   seen: { trendyol?: { stock, price }, hepsiburada?: { stock, price } } }] }
// → { status: "sent", updates } | { status: "changed", changed } (mağazadaki değer ekrandakinden
//   farklı; hiçbir şey gönderilmedi)
marketplaceProductsRouter.post("/changes", async (req, res) => {
  try {
    res.json({ data: await sendMarketplaceChanges((req.body ?? {}).items, req.currentUser.id) });
  } catch (err) {
    sendError(res, err);
  }
});

// POST /marketplace-products/updates/:id/dismiss — sorunlu gönderimin uyarısını kapatır.
marketplaceProductsRouter.post("/updates/:id/dismiss", async (req, res) => {
  try {
    res.json({ data: await dismissUpdate(parseId(req.params.id)) });
  } catch (err) {
    sendError(res, err);
  }
});

// POST /marketplace-products/links — body: { trendyolId, hepsiburadaId }
marketplaceProductsRouter.post("/links", async (req, res) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const data = await linkListings(
      { trendyolId: body.trendyolId, hepsiburadaId: body.hepsiburadaId },
      req.currentUser.id,
    );
    res.status(201).json({ data });
  } catch (err) {
    sendError(res, err);
  }
});

// DELETE /marketplace-products/links/:id
marketplaceProductsRouter.delete("/links/:id", async (req, res) => {
  try {
    res.json({ data: await unlinkListings(parseId(req.params.id)) });
  } catch (err) {
    sendError(res, err);
  }
});

// POST /marketplace-products/singles — body: { channel, id, single }
marketplaceProductsRouter.post("/singles", async (req, res) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    res.json({
      data: await setSingleStore({ channel: body.channel, id: body.id, single: body.single }, req.currentUser.id),
    });
  } catch (err) {
    sendError(res, err);
  }
});
