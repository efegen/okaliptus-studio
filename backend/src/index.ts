import { createServer } from "node:http";

import { env } from "./config/env.js";
import { closeDatabaseConnection, verifyDatabaseConnection } from "./db/connection.js";
import { createApp } from "./server/app.js";
import { startOrderPoller, stopOrderPoller } from "./services/trendyol/order-poller.js";
import { startHepsiburadaOrderPoller, stopHepsiburadaOrderPoller } from "./services/hepsiburada/order-poller.js";
import { startNotificationScheduler, stopNotificationScheduler } from "./services/notification-scheduler.js";
import { startSiteRefreshScheduler, stopSiteRefreshScheduler } from "./services/site-refresh.service.js";
import { startMarketplaceUpdates, stopMarketplaceUpdates } from "./services/marketplace-updates.service.js";
import { closeAllStreams } from "./services/live-sync.service.js";
import { startSiteStats, stopSiteStats } from "./services/site-stats.service.js";

async function main(): Promise<void> {
  await verifyDatabaseConnection();

  const app = createApp();
  const server = createServer(app);

  // Bind explicitly to 0.0.0.0 so Railway's edge proxy can reach the
  // container. Default binding can land on ::/127.0.0.1 only in some
  // container setups, which yields 502 from the platform router.
  server.listen(env.port, "0.0.0.0", () => {
    console.log(`Backend server listening on 0.0.0.0:${env.port}.`);
  });

  // Model C / Faz 1: Trendyol sipariş poller'ı (flag + kimlik + interval kendi
  // içinde kontrol edilir; gerekmiyorsa sessizce başlamaz).
  startOrderPoller();

  // Hepsiburada sipariş listesi ısıtıcısı (salt-okuma; kimlik yoksa başlamaz).
  startHepsiburadaOrderPoller();

  // Etap 4: bildirim zamanlayıcısı (ders hatırlatma + durum dürtmesi + yeni
  // sipariş). VAPID + interval kendi içinde kontrol edilir.
  startNotificationScheduler();

  // Web sitesi mağazası: Trendyol listesini günde bir yeniler, site listesi
  // değişince siteyi yeniden build ettirir (bkz. site-refresh.service.ts).
  startSiteRefreshScheduler();

  // Web sitesi ziyaret istatistikleri: bellekteki süre/kaydırma değerlerini
  // 20 saniyede bir yazar, günde birkaç kez özet çıkarır (bkz. site-stats.service.ts).
  startSiteStats();

  // Mağazalara gönderilen stok/fiyat değişikliklerinin izlenmesi: önceki süreçten
  // yarım kalan varsa sürdürür (yalnız okur, yeniden göndermez).
  startMarketplaceUpdates();

  const shutdown = async (signal: string) => {
    console.log(`${signal} received, shutting down.`);

    stopOrderPoller();
    stopHepsiburadaOrderPoller();
    stopNotificationScheduler();
    stopSiteRefreshScheduler();
    stopMarketplaceUpdates();
    await stopSiteStats();
    // Açık SSE akışları bitmeden server.close() tamamlanmaz; önce kapat ki
    // istemciler yeni sunucuya hemen yeniden bağlansın.
    closeAllStreams();
    server.close(async () => {
      await closeDatabaseConnection();
      process.exit(0);
    });
  };

  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });

  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
}

main().catch(async (error) => {
  console.error("Backend startup failed.");
  console.error(error);
  await closeDatabaseConnection();
  process.exit(1);
});
