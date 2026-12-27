// GET /channels/insights — iki pazaryerinin birleşik özeti (salt-okuma).

import { Router } from "express";

import { getMarketplaceInsights } from "../../services/marketplace-insights.service.js";
import { parseInsightPeriod } from "../../services/trendyol/insights.service.js";
import { sendError } from "../middleware/response.js";
import { requireCan } from "../middleware/requireRole.js";

export const channelsRouter = Router();

// GET /channels/insights?period=hafta|ay|gecen — mobil Siparişler ekranının özet
// şeridi + detayları, Trendyol + Hepsiburada birleşik ve kanal başına (byChannel):
// satış, sana kalan (komisyon / kargo / KDV / kesintiler), en çok satanlar, ödemeler.
// SALT-OKUMA. Finansal veri → ayrıca finance.read. marketplace_sync kapalıysa 409.
channelsRouter.get("/insights", requireCan("finance.read"), async (req, res) => {
  try {
    const period = parseInsightPeriod(req.query.period);
    const data = await getMarketplaceInsights(period);
    res.json({ data });
  } catch (err) {
    sendError(res, err);
  }
});
