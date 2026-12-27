// Trendyol sipariş listesi ısıtıcısı (in-process, singleton).
//
// TRENDYOL_ORDER_POLL_MS'te bir (varsayılan ~3 dk) Siparişler ekranının snapshot'ını
// tazeler; TRENDYOL_NEW_ORDER_POLL_MS'te bir (~1 dk) yeni sipariş var mı bakar ve
// bildirimi hemen tetikler. SALT-OKUMA: Trendyol'a yazmaz, stoğa dokunmaz. Flag
// (marketplaceSyncEnabled) ve kimlik her tick'te okunur; kapalıyken sessizce atlar.
// Hata asla süreci düşürmez.

import { env } from "../../config/env.js";
import { getSettings } from "../settings.service.js";
import { isTrendyolConfigured } from "./client.js";
import { checkNewTrendyolOrders, warmOrdersSnapshot } from "./orders.service.js";

let timer: ReturnType<typeof setInterval> | null = null;
let running = false; // süreç-içi üst üste binme koruması
// Hızlı yeni sipariş kontrolü (TRENDYOL_NEW_ORDER_POLL_MS, ~1 dk) — ayrı zamanlayıcı,
// yalnız son 2 günü okur ve yeni siparişin bildirimini hemen tetikler. Salt-okuma.
let newOrderTimer: ReturnType<typeof setInterval> | null = null;
let newOrderRunning = false;

async function newOrderTick(): Promise<void> {
  if (newOrderRunning) return;
  newOrderRunning = true;
  try {
    if (!isTrendyolConfigured()) return;
    const settings = await getSettings();
    if (settings.marketplaceSyncEnabled) await checkNewTrendyolOrders();
  } catch (err) {
    console.error("[trendyol-poll] yeni sipariş kontrolü hatası:", err instanceof Error ? err.message : err);
  } finally {
    newOrderRunning = false;
  }
}

// Pazaryeri Siparişleri ekranı (marketplace_sync_enabled umbrella flag) için sipariş
// listesi snapshot'ını arka planda tazeler → kullanıcı ekranı açınca canlı beklemeden
// ANINDA görür. Salt-okunur; DB'ye/stoğa yazmaz. Hata sızmaz (içeride yutulur).
async function warmOrdersTick(): Promise<void> {
  try {
    await warmOrdersSnapshot();
  } catch (err) {
    console.error("[trendyol-poll] sipariş listesi ısıtma hatası:", err instanceof Error ? err.message : err);
  }
}

async function tick(): Promise<void> {
  if (running) return; // önceki tick hâlâ sürüyor
  running = true;
  try {
    if (!isTrendyolConfigured()) return;
    const settings = await getSettings();
    if (settings.marketplaceSyncEnabled) {
      await warmOrdersTick();
    }
  } catch (err) {
    // Defansif: hata asla yukarı sızmaz, süreç ayakta kalır.
    console.error("[trendyol-poll] hata:", err instanceof Error ? err.message : err);
  } finally {
    running = false;
  }
}

export function startOrderPoller(): void {
  if (timer) return; // zaten başladı
  const ms = env.trendyolOrderPollMs;
  if (!ms || ms <= 0) {
    console.log("[trendyol-poll] devre dışı (TRENDYOL_ORDER_POLL_MS=0).");
    return;
  }
  if (!isTrendyolConfigured()) {
    console.log("[trendyol-poll] Trendyol kimliği yok; poller başlatılmadı.");
    return;
  }
  // İlk tick ms sonra (boot'u yavaşlatma); anlık ihtiyaç manuel uçla karşılanır.
  timer = setInterval(() => {
    void tick();
  }, ms);
  // Timer süreci canlı tutmasın (temiz kapanış).
  if (typeof timer.unref === "function") timer.unref();
  const fastMs = env.trendyolNewOrderPollMs;
  if (fastMs > 0) {
    newOrderTimer = setInterval(() => {
      void newOrderTick();
    }, fastMs);
    if (typeof newOrderTimer.unref === "function") newOrderTimer.unref();
  }
  console.log(
    `[trendyol-poll] başladı (her ${Math.round(ms / 1000)}sn, yeni sipariş ${fastMs > 0 ? `her ${Math.round(fastMs / 1000)}sn` : "kapalı"}).`,
  );
}

export function stopOrderPoller(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  if (newOrderTimer) {
    clearInterval(newOrderTimer);
    newOrderTimer = null;
  }
}
