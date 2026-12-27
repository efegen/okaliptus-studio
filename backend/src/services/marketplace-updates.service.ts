// Stok ve fiyat değişikliklerini mağazalara gönderme ve SONUCUNU izleme.
//
// Gönderme (sendMarketplaceChanges), sırayla; bir adım takılırsa hiçbir şey gönderilmez:
//   1. Ana anahtar açık mı (studio_settings.marketplace_edit_enabled, varsayılan kapalı).
//   2. Eşleşme ekrandakiyle aynı mı (stok, eşleşmiş iki ilana birlikte yazılır).
//   3. Aynı değerin önceki gönderimi sürüyor mu.
//   4. Mağazadaki ANLIK değer okunur. Kullanıcının gördüğünden farklıysa (o arada satış
//      olmuş olabilir) gönderilmez, güncel değer döner; ekran sorar.
//   5. Mağaza kuralları: HB'nin kapattığı yönler, TY'de %70'ten fazla indirim (ürünü kilitler).
//   6. Mağazada zaten aynı olan değer gönderilmez. Stok ve fiyat ayrı istektir: biri
//      reddedilirse öteki yine geçer.
// Yazma isteği asla kendiliğinden yeniden denenmez.
//
// İzleme (checkPendingUpdates): mağazanın "kabul ettim" demesi yetmez, "güncellendi"
// yalnız yeni değer mağazadan GERİ OKUNUNCA yazılır. 10 dakikada görünmezse
// "unconfirmed". Kayıtlar veritabanında olduğu için yeniden başlatma izlemeyi bozmaz.

import { pool } from "../db/connection.js";
import { AppError, ValidationError } from "./errors.js";
import { publishWrite } from "./live-sync.service.js";
import { hepsiburadaIo, StoreRejectedError, trendyolIo, type LiveListing, type StoreIo, type UpdateKind } from "./marketplace-store-io.js";
import { getSettings } from "./settings.service.js";
import { rollbackQuietly } from "./shared.js";
import { MarketplaceSyncDisabledError } from "./trendyol/orders.service.js";

export type StoreChannel = "trendyol" | "hepsiburada";
const CHANNELS: readonly StoreChannel[] = ["trendyol", "hepsiburada"];
const STORE = {
  trendyol: { name: "Trendyol", at: "Trendyol’da" },
  hepsiburada: { name: "Hepsiburada", at: "Hepsiburada’da" },
} as const;

const PENDING = ["sending", "sent", "accepted"] as const;
export const CONFIRM_TIMEOUT_MS = 10 * 60_000;
/** Bu oranı aşan indirim Trendyol'da ürünü anında kilitler. */
const TY_MAX_DROP = 0.7;
const MAX_ITEMS = 60;
const MAX_STOCK = 20_000; // Trendyol'un ürün başına sınırı
const MAX_PRICE = 1_000_000;

export class MarketplaceEditDisabledError extends AppError {
  constructor() {
    super("MARKETPLACE_EDIT_DISABLED", "Stok ve fiyat gönderme kapalı. Ayarlar → Pazaryeri'nden açılır.", 409);
  }
}
export class MarketplaceUpdateBusyError extends AppError {
  constructor() {
    super("MARKETPLACE_UPDATE_BUSY", "Bu ürünün önceki değişikliği hâlâ gönderiliyor. Bitince tekrar kaydet.", 409);
  }
}
export class MarketplaceReadError extends AppError {
  constructor(channel: StoreChannel) {
    super("MARKETPLACE_READ_FAILED", `${STORE[channel].name} okunamadı. Hiçbir şey gönderilmedi, biraz sonra tekrar dene.`, 502);
  }
}
class LinkChangedError extends AppError {
  constructor() {
    super("MARKETPLACE_LINK_CONFLICT", "Eşleşme değişmiş. Listeyi yenileyip tekrar dene.", 409);
  }
}

export type UpdateStatus = "pending" | "applied" | "rejected" | "unconfirmed";
export type StoreUpdate = {
  id: string;
  channel: StoreChannel;
  listingId: string;
  kind: UpdateKind;
  from: number | null;
  to: number;
  status: UpdateStatus;
  reason: string | null;
  requestedAt: string;
  settledAt: string | null;
};

type Row = {
  id: string; channel: StoreChannel; external_id: string; kind: UpdateKind; old_value: string | null; new_value: string;
  status: string; batch_id: string | null; reason: string | null; requested_at: Date; checked_at: Date | null; settled_at: Date | null;
};

const num = (v: string | null) => (v === null ? null : Number(v));

function toUpdate(r: Row): StoreUpdate {
  return {
    id: r.id,
    channel: r.channel,
    listingId: r.external_id,
    kind: r.kind,
    from: num(r.old_value),
    to: Number(r.new_value),
    status: (PENDING as readonly string[]).includes(r.status) ? "pending" : (r.status as UpdateStatus),
    reason: r.reason,
    requestedAt: r.requested_at.toISOString(),
    settledAt: r.settled_at?.toISOString() ?? null,
  };
}

/**
 * Ekranda gösterilecek durumlar: ilan + değer başına yalnız SON gönderim. Sorunlular
 * kapatılana ya da yenisi gönderilene kadar, güncellenenler bir gün durur.
 */
export async function listUpdates(): Promise<StoreUpdate[]> {
  const res = await pool.query<Row>(
    `SELECT * FROM (
       SELECT DISTINCT ON (channel, external_id, kind) *
         FROM marketplace_updates ORDER BY channel, external_id, kind, id DESC
     ) last
      WHERE dismissed_at IS NULL
        AND (status <> 'applied' OR settled_at > now() - interval '24 hours')
      ORDER BY id`,
  );
  return res.rows.map(toUpdate);
}

/** Reddedilen ya da yansımayan bir gönderimin uyarısını kapatır (mağazadaki değer geçerli kalır). */
export async function dismissUpdate(id: string): Promise<{ id: string }> {
  await pool.query(
    "UPDATE marketplace_updates SET dismissed_at = now() WHERE id = $1 AND status IN ('rejected', 'unconfirmed') AND dismissed_at IS NULL",
    [id],
  );
  return { id };
}

// ─── İsteği okuma ────────────────────────────────────────────────────────────

type Seen = { stock: number; price: number | null };
type Wanted = { channel: StoreChannel; id: string; kind: UpdateKind; value: number; seen: number | null };
type Item = { ids: Partial<Record<StoreChannel, string>>; wanted: Wanted[]; touchesStock: boolean };

const same = (a: number | null | undefined, b: number | null | undefined) =>
  a === b || (a != null && b != null && Math.abs(a - b) < 0.005);

function parseItems(input: unknown): Item[] {
  if (!Array.isArray(input) || input.length === 0) throw new ValidationError("Değişiklik yok.");
  if (input.length > MAX_ITEMS) throw new ValidationError(`Bir seferde en fazla ${MAX_ITEMS} ürün kaydedilebilir.`);
  const used = new Set<string>();
  return input.map((raw) => {
    const o = (raw ?? {}) as Record<string, unknown>;
    const ids: Item["ids"] = {};
    for (const [channel, field] of [["trendyol", "trendyolId"], ["hepsiburada", "hepsiburadaId"]] as const) {
      const id = o[field];
      if (id === undefined || id === null) continue;
      if (typeof id !== "string" || id.length === 0 || id.length > 200) throw new ValidationError("Geçersiz ilan.");
      if (used.has(`${channel}:${id}`)) throw new ValidationError("Aynı ilan iki kez gönderildi.");
      used.add(`${channel}:${id}`);
      ids[channel] = id;
    }
    const seen = (o.seen ?? {}) as Partial<Record<StoreChannel, Partial<Seen>>>;
    const prices = (o.prices ?? {}) as Partial<Record<StoreChannel, unknown>>;
    const wanted: Wanted[] = [];
    for (const channel of CHANNELS) {
      const id = ids[channel];
      if (o.stock !== undefined && id) {
        if (!Number.isInteger(o.stock) || (o.stock as number) < 0 || (o.stock as number) > MAX_STOCK) {
          throw new ValidationError(`Stok 0 ile ${MAX_STOCK.toLocaleString("tr-TR")} arasında tam sayı olmalı.`);
        }
        const s = seen[channel]?.stock;
        wanted.push({ channel, id, kind: "stock", value: o.stock as number, seen: typeof s === "number" ? s : null });
      }
      const price = prices[channel];
      if (price !== undefined) {
        if (!id) throw new ValidationError(`Ürünün ${STORE[channel].at} ilanı yok.`);
        if (typeof price !== "number" || !Number.isFinite(price) || price <= 0 || price > MAX_PRICE) {
          throw new ValidationError("Fiyat sıfırdan büyük olmalı.");
        }
        const p = seen[channel]?.price;
        wanted.push({ channel, id, kind: "price", value: Math.round(price * 100) / 100, seen: typeof p === "number" ? p : null });
      }
    }
    if (wanted.length === 0) throw new ValidationError("Değişiklik yok.");
    return { ids, wanted, touchesStock: o.stock !== undefined };
  });
}

// Stok, eşleşmiş iki ilana birlikte yazılır: ekrandaki eşleşme sunucudakiyle aynı olmalı.
async function assertLinks(items: Item[]): Promise<void> {
  const links = await pool.query<{ trendyol_id: string; hepsiburada_id: string }>(
    "SELECT trendyol_id, hepsiburada_id FROM marketplace_links WHERE trendyol_id = ANY($1::text[]) OR hepsiburada_id = ANY($2::text[])",
    [items.map((i) => i.ids.trendyol ?? ""), items.map((i) => i.ids.hepsiburada ?? "")],
  );
  for (const { ids, touchesStock } of items) {
    const link = links.rows.find((l) => l.trendyol_id === ids.trendyol || l.hepsiburada_id === ids.hepsiburada);
    const paired = Boolean(ids.trendyol && ids.hepsiburada);
    if (paired && !(link && link.trendyol_id === ids.trendyol && link.hepsiburada_id === ids.hepsiburada)) throw new LinkChangedError();
    if (!paired && touchesStock && link) throw new LinkChangedError();
  }
}

// ─── Mağaza kuralları ────────────────────────────────────────────────────────

function assertAllowed(w: Wanted, live: LiveListing): void {
  const s = STORE[w.channel];
  if (w.kind === "stock") {
    if (live.noStockDecrease && w.value < live.stock) {
      throw new AppError("MARKETPLACE_NOT_ALLOWED", `${s.name} bu ilanda stok azaltmaya şu an izin vermiyor.`, 422);
    }
    return;
  }
  const now = live.price;
  if (now === null || now <= 0) return;
  if (live.noPriceIncrease && w.value > now) {
    throw new AppError("MARKETPLACE_NOT_ALLOWED", `${s.name} bu ilanda fiyat artırmaya şu an izin vermiyor.`, 422);
  }
  if (live.noPriceDecrease && w.value < now) {
    throw new AppError("MARKETPLACE_NOT_ALLOWED", `${s.name} bu ilanda fiyat düşürmeye şu an izin vermiyor.`, 422);
  }
  if (w.channel === "trendyol" && (now - w.value) / now > TY_MAX_DROP) {
    throw new AppError("MARKETPLACE_NOT_ALLOWED", "Trendyol, fiyatı bir kerede yüzde 70’ten fazla düşen ürünü kilitliyor. Daha az düşür.", 422);
  }
}

// ─── Mağazayla konuşma ───────────────────────────────────────────────────────

export type UpdateDeps = {
  /** Testler sahte mağaza verir; verilince arka plan zamanlayıcısı da kurulmaz. */
  io?: Record<StoreChannel, StoreIo>;
  now?: () => Date;
};

const REAL_IO: Record<StoreChannel, StoreIo> = { trendyol: trendyolIo, hepsiburada: hepsiburadaIo };

// Mağazadan yeni okunan değerleri listenin snapshot'ına da yazar.
async function patchSnapshot(channel: StoreChannel, live: Map<string, LiveListing>): Promise<void> {
  for (const [id, l] of live) {
    if (channel === "trendyol") {
      // Bu uç "satışta mı" bilgisini vermez: stok yeniden gelince eski "satışta değil"
      // geçersizdir, sonraki tam yenilemeye kadar bilinmiyor (NULL) sayılır.
      await pool.query(
        `UPDATE channel_products
            SET on_sale = CASE WHEN COALESCE(quantity, 0) = 0 AND $2::int > 0 AND on_sale IS FALSE THEN NULL ELSE on_sale END,
                quantity = $2, sale_price = COALESCE($3, sale_price), list_price = COALESCE($4, list_price)
          WHERE channel = 'trendyol' AND external_id = $1`,
        [id, l.stock, l.price, l.listPrice ?? null],
      );
    } else {
      const raw = (l.raw ?? null) as { isSalable?: boolean } | null;
      await pool.query(
        `UPDATE channel_products
            SET quantity = $2, sale_price = COALESCE($3, sale_price), locked = COALESCE($4, locked),
                on_sale = COALESCE($5, on_sale), raw = COALESCE($6::jsonb, raw)
          WHERE channel = 'hepsiburada' AND external_id = $1`,
        [id, l.stock, l.price, l.locked ?? null, raw?.isSalable ?? null, raw ? JSON.stringify(raw) : null],
      );
    }
  }
}

async function readLive(io: StoreIo, channel: StoreChannel, ids: string[]): Promise<Map<string, LiveListing>> {
  let live: Map<string, LiveListing>;
  try {
    live = await io.read(ids);
  } catch (err) {
    console.error(`[stok-fiyat] ${channel} anlık değer okunamadı:`, err instanceof Error ? err.message : err);
    throw new MarketplaceReadError(channel);
  }
  if (ids.some((id) => !live.has(id))) {
    throw new AppError("MARKETPLACE_LISTING_NOT_FOUND", `Ürün ${STORE[channel].at} bulunamadı. Hiçbir şey gönderilmedi, listeyi yenile.`, 404);
  }
  return live;
}

export type ChangedValue = { channel: StoreChannel; listingId: string; kind: UpdateKind; seen: number | null; now: number | null };
export type SendResult =
  | { status: "changed"; changed: ChangedValue[] }
  | { status: "sent"; updates: StoreUpdate[] };

export async function sendMarketplaceChanges(input: unknown, actorUserId: number | string | null, deps: UpdateDeps = {}): Promise<SendResult> {
  const settings = await getSettings();
  if (!settings.marketplaceSyncEnabled) throw new MarketplaceSyncDisabledError();
  if (!settings.marketplaceEditEnabled) throw new MarketplaceEditDisabledError();
  const io = deps.io ?? REAL_IO;

  const items = parseItems(input);
  await assertLinks(items);
  const wanted = items.flatMap((i) => i.wanted);
  const byChannel = (channel: StoreChannel) => wanted.filter((w) => w.channel === channel);
  const idsOf = (channel: StoreChannel) => [...new Set(byChannel(channel).map((w) => w.id))];

  const last = await pool.query<Pick<Row, "channel" | "external_id" | "kind" | "status">>(
    `SELECT DISTINCT ON (channel, external_id, kind) channel, external_id, kind, status
       FROM marketplace_updates
      WHERE (channel = 'trendyol' AND external_id = ANY($1::text[])) OR (channel = 'hepsiburada' AND external_id = ANY($2::text[]))
      ORDER BY channel, external_id, kind, id DESC`,
    [idsOf("trendyol"), idsOf("hepsiburada")],
  );
  const lastStatus = (w: Wanted) => last.rows.find((r) => r.channel === w.channel && r.external_id === w.id && r.kind === w.kind)?.status;
  if (wanted.some((w) => (PENDING as readonly string[]).includes(lastStatus(w) ?? ""))) throw new MarketplaceUpdateBusyError();

  const channels = CHANNELS.filter((c) => byChannel(c).length > 0);
  const live = {} as Record<StoreChannel, Map<string, LiveListing>>;
  await Promise.all(channels.map(async (c) => { live[c] = await readLive(io[c], c, idsOf(c)); }));
  for (const c of channels) await patchSnapshot(c, live[c]);

  const nowOf = (w: Wanted) => {
    const l = live[w.channel].get(w.id)!;
    return w.kind === "stock" ? l.stock : l.price;
  };
  const changed = wanted.filter((w) => !same(w.seen, nowOf(w)));
  if (changed.length > 0) {
    return { status: "changed", changed: changed.map((w) => ({ channel: w.channel, listingId: w.id, kind: w.kind, seen: w.seen, now: nowOf(w) })) };
  }
  for (const w of wanted) assertAllowed(w, live[w.channel].get(w.id)!);

  // Zaten aynı olanı gönderme. İstisna: son gönderimin akıbeti belirsizse o hâlâ yolda
  // olabilir; istenen değer yine de gönderilir ki sonradan uygulanan eskisi kalmasın.
  const toSend = wanted.filter((w) => !same(w.value, nowOf(w)) || lastStatus(w) === "unconfirmed");
  if (toSend.length === 0) return { status: "sent", updates: [] };

  const rows: Row[] = [];
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const w of toSend) {
      const res = await client.query<Row>(
        `INSERT INTO marketplace_updates (channel, external_id, kind, old_value, new_value, requested_by)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
        [w.channel, w.id, w.kind, nowOf(w), w.value, actorUserId],
      );
      rows.push(res.rows[0]!);
    }
    await client.query("COMMIT");
  } catch (err) {
    await rollbackQuietly(client);
    // Aynı anda basılan ikinci "Kaydet": tekil "sürüyor" kuralına takılır.
    if ((err as { code?: string }).code === "23505") throw new MarketplaceUpdateBusyError();
    throw err;
  } finally {
    client.release();
  }

  // Buradan sonra hata FIRLATILMAZ: istek mağazaya gitmiş olabilir, sonuç satırlarda durur.
  const groups = channels.flatMap((channel) => (["stock", "price"] as const).map((kind) => ({
    channel, kind, rows: rows.filter((r) => r.channel === channel && r.kind === kind),
  }))).filter((g) => g.rows.length > 0);
  await Promise.all(groups.map(async (g) => {
    const ids = g.rows.map((r) => r.id);
    try {
      const batchId = await io[g.channel].send(
        g.kind,
        g.rows.map((r) => ({ id: r.external_id, value: Number(r.new_value), listPrice: live[g.channel].get(r.external_id)?.listPrice ?? null })),
      );
      await pool.query("UPDATE marketplace_updates SET status = 'sent', batch_id = $2 WHERE id = ANY($1::bigint[])", [ids, batchId]);
    } catch (err) {
      if (err instanceof StoreRejectedError) {
        await pool.query(
          "UPDATE marketplace_updates SET status = 'rejected', reason = $2, settled_at = now() WHERE id = ANY($1::bigint[])",
          [ids, err.message],
        );
        return;
      }
      // Zaman aşımı / sunucu hatası: ulaştı mı bilinmiyor → geri okuyarak anlaşılır.
      console.error(`[stok-fiyat] ${g.channel} ${g.kind} yanıtı belirsiz:`, err instanceof Error ? err.message : err);
      await pool.query("UPDATE marketplace_updates SET status = 'sent' WHERE id = ANY($1::bigint[])", [ids]);
    }
  }));

  if (!deps.io) scheduleCheck();
  const saved = await pool.query<Row>("SELECT * FROM marketplace_updates WHERE id = ANY($1::bigint[]) ORDER BY id", [rows.map((r) => r.id)]);
  return { status: "sent", updates: saved.rows.map(toUpdate) };
}

// ─── İzleme ──────────────────────────────────────────────────────────────────

/**
 * Mağazadan okunan değer, gönderdiğimizin uygulandığını gösteriyor mu? Stokta yeni değerin
 * hemen ardından satış olabilir (14 yazdık, 13 okuduk): mağaza kabul ettiyse ve okunan
 * değer eskisinden çok yenisine yakınsa uygulanmış sayılır.
 */
export function isApplied(kind: UpdateKind, from: number | null, to: number, live: number | null, accepted: boolean): boolean {
  if (live === null) return false;
  if (same(live, to)) return true;
  if (kind !== "stock" || !accepted || live > to) return false;
  return from === null || to - live < Math.abs(live - from);
}

const checkEvery = (ageMs: number) => (ageMs < 40_000 ? 3_000 : ageMs < 180_000 ? 10_000 : 30_000);

let checking: Promise<number> | null = null;

/** Süren gönderimlerin sonucunu sorar; kalan süren sayısını döner. Mağazaya yazmaz. */
export async function checkPendingUpdates(deps: UpdateDeps = {}): Promise<number> {
  checking ??= runCheck(deps).finally(() => { checking = null; });
  return checking;
}

async function runCheck(deps: UpdateDeps): Promise<number> {
  const io = deps.io ?? REAL_IO;
  const now = deps.now?.() ?? new Date();
  const pending = await pool.query<Row>("SELECT * FROM marketplace_updates WHERE status = ANY($1::text[]) ORDER BY id", [[...PENDING]]);
  const due = pending.rows.filter((r) => {
    const age = now.getTime() - r.requested_at.getTime();
    // Gönderme isteği hâlâ sürüyor olabilir; satırına o yazacak.
    if (r.status === "sending" && age < 60_000) return false;
    return !r.checked_at || now.getTime() - r.checked_at.getTime() >= checkEvery(age) - 500;
  });

  let settled = 0;
  for (const channel of CHANNELS) {
    const rows = due.filter((r) => r.channel === channel);
    if (rows.length === 0) continue;
    const verdicts = new Map<string, { verdict: string; reason: string | null }>();

    const batches = new Map<string, Row[]>();
    for (const r of rows) {
      if (r.status === "accepted") verdicts.set(r.id, { verdict: "accepted", reason: null });
      else if (r.batch_id) batches.set(`${r.kind}|${r.batch_id}`, [...(batches.get(`${r.kind}|${r.batch_id}`) ?? []), r]);
    }
    for (const group of batches.values()) {
      try {
        const res = await io[channel].result(group[0]!.kind, group[0]!.batch_id!, group.map((r) => r.external_id));
        for (const r of group) verdicts.set(r.id, res.get(r.external_id) ?? { verdict: "pending", reason: null });
      } catch (err) {
        console.error(`[stok-fiyat] ${channel} sonucu okunamadı:`, err instanceof Error ? err.message : err);
      }
    }

    let live = new Map<string, LiveListing>();
    try {
      live = await io[channel].read([...new Set(rows.map((r) => r.external_id))]);
      await patchSnapshot(channel, live);
    } catch (err) {
      console.error(`[stok-fiyat] ${channel} geri okunamadı:`, err instanceof Error ? err.message : err);
    }

    for (const r of rows) {
      const v = verdicts.get(r.id);
      const l = live.get(r.external_id);
      const value = l ? (r.kind === "stock" ? l.stock : l.price) : null;
      let status: string = r.status;
      let reason: string | null = null;
      if (v?.verdict === "rejected") {
        status = "rejected";
        reason = v.reason;
      } else if (!(l?.locked && v?.verdict !== "accepted") && isApplied(r.kind, num(r.old_value), Number(r.new_value), value, v?.verdict === "accepted")) {
        // Kilitli ilanda değer görünse de mağazanın sonucu beklenir: HB aralık dışı fiyatı
        // yazıp ilanı kilitler, bu "güncellendi" değildir.
        status = "applied";
      } else if (now.getTime() - r.requested_at.getTime() >= CONFIRM_TIMEOUT_MS) {
        status = "unconfirmed";
      } else if (v?.verdict === "accepted") {
        status = "accepted";
      }
      const done = !(PENDING as readonly string[]).includes(status);
      if (done) settled += 1;
      await pool.query(
        `UPDATE marketplace_updates SET status = $2, reason = $3, checked_at = $4, settled_at = CASE WHEN $5 THEN $4::timestamptz END
          WHERE id = $1 AND status = ANY($6::text[])`,
        [r.id, status, reason, now, done, [...PENDING]],
      );
    }
  }
  // Ekranı açık olan herkes sonucu görsün (sinyal veri taşımaz).
  if (settled > 0) publishWrite("POST", "/marketplace-products");
  return pending.rows.length - settled;
}

/** Tam yenilemeden sonra: "yansımadı" denmiş bir değer artık mağazada görünüyorsa düzeltir. */
export async function settleLateUpdates(): Promise<void> {
  await pool.query(
    `UPDATE marketplace_updates u SET status = 'applied', settled_at = now()
       FROM channel_products cp
      WHERE u.status = 'unconfirmed' AND u.dismissed_at IS NULL
        AND cp.channel = u.channel AND cp.external_id = u.external_id
        AND u.new_value = CASE u.kind WHEN 'stock' THEN cp.quantity::numeric ELSE cp.sale_price END
        AND NOT EXISTS (SELECT 1 FROM marketplace_updates n
                         WHERE n.channel = u.channel AND n.external_id = u.external_id AND n.kind = u.kind AND n.id > u.id)`,
  );
}

// ─── Zamanlayıcı ─────────────────────────────────────────────────────────────
// Yalnız süren gönderim varken çalışır; süreç içi (tek süreç varsayımı).

let timer: NodeJS.Timeout | null = null;
let stopped = false;

function scheduleCheck(delay = 3_000): void {
  if (timer || stopped) return;
  timer = setTimeout(() => {
    timer = null;
    checkPendingUpdates()
      .then((left) => { if (left > 0) scheduleCheck(); })
      .catch((err) => {
        console.error("[stok-fiyat] izleme hatası:", err instanceof Error ? err.message : err);
        scheduleCheck(30_000);
      });
  }, delay);
  timer.unref();
}

/** Açılışta: önceki süreçten kalan gönderimlerin izlenmesine devam eder. */
export function startMarketplaceUpdates(): void {
  stopped = false;
  scheduleCheck();
}

export function stopMarketplaceUpdates(): void {
  stopped = true;
  if (timer) clearTimeout(timer);
  timer = null;
}
