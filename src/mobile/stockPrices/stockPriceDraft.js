// Ürün sayfasındaki düzenlemenin kuralları (saf fonksiyonlar).
//
// Taslak yalnız elle yazılanı tutar: { [birim]: { stock?, trendyol?, hepsiburada? } },
// değerler kutudaki metindir ("449,90"). Yazılmayan alan mağazadaki değerdir.

import { STORES, STORE_IDS, money, updateOf } from './stockPriceModel';

export const BIG_CHANGE = 0.3; // bu oranı geçen fiyat değişikliği önizlemede uyarılır
export const TY_MAX_DROP = 0.7; // Trendyol daha büyük indirimde ürünü kilitler (sunucu da engeller)

export const cleanStock = (text) => String(text).replace(/\D/g, '').slice(0, 5);
export const cleanPrice = (text) => String(text).replace(/[^\d.,]/g, '').slice(0, 10);

/** "14" → 14, boş → null */
export function parseStock(text) {
  const t = cleanStock(text);
  return t === '' ? null : Number(t);
}

/** "2.199" → 2199 · "449,90" → 449.9 · "449.90" → 449.9 · boş/bozuk → null */
export function parsePrice(text) {
  const t = String(text ?? '').replace(/[^\d.,]/g, '');
  if (!t) return null;
  const plain = t.includes(',')
    ? t.replace(/\./g, '').replace(',', '.')
    : /^\d*\.\d{1,2}$/.test(t) ? t : t.replace(/\./g, '');
  const n = Number(plain);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

export const priceText = (n) => (n === null || n === undefined ? '' : Number.isInteger(n) ? String(n) : n.toFixed(2).replace('.', ','));

const same = (a, b) => a === b || (a !== null && b !== null && Math.abs(a - b) < 0.005);

/** Kutuda görünen metin. */
export function fieldText(unit, draft, field) {
  const typed = draft[unit.key]?.[field];
  if (typed !== undefined) return typed;
  return field === 'stock' ? String(unit.stock) : priceText(unit[field]?.price ?? null);
}

function stockChanged(unit, draft) {
  const typed = draft[unit.key]?.stock;
  // Adetler farklıyken bir sayı seçmek de değişikliktir: öteki mağaza ona eşitlenir.
  return typed !== undefined && (unit.differs || parseStock(typed) !== unit.stock);
}

function priceChanged(unit, draft, store) {
  const typed = draft[unit.key]?.[store];
  return Boolean(unit[store]) && typed !== undefined && !same(parsePrice(typed), unit[store].price);
}

export const isFieldChanged = (unit, draft, field) =>
  (field === 'stock' ? stockChanged(unit, draft) : priceChanged(unit, draft, field));

export const isUnitChanged = (unit, draft) => ['stock', ...STORE_IDS].some((f) => isFieldChanged(unit, draft, f));

/** Değişen alanın kaydedilmesine engel olan şey; yoksa null. */
export function fieldProblem(unit, draft, field) {
  if (!isFieldChanged(unit, draft, field)) return null;
  const stores = field === 'stock' ? STORE_IDS.filter((s) => unit[s]) : [field];
  const kind = field === 'stock' ? 'stock' : 'price';
  if (stores.some((s) => updateOf(unit[s], kind)?.status === 'pending')) return 'Önceki değişiklik bitince kaydedebilirsin';
  if (field === 'stock') {
    const n = parseStock(draft[unit.key].stock);
    if (n === null) return 'Adet yaz';
    if (n > 20000) return 'En fazla 20.000 olabilir';
    if (unit.hepsiburada?.noStockDecrease && n < unit.hepsiburada.stock) return 'Hepsiburada stok azaltmaya şu an izin vermiyor';
    return null;
  }
  const n = parsePrice(draft[unit.key][field]);
  const now = unit[field].price;
  if (!(n > 0)) return 'Fiyat yaz';
  if (now === null) return null;
  if (unit[field].noPriceIncrease && n > now) return `${STORES[field].name} artırmaya şu an izin vermiyor`;
  if (unit[field].noPriceDecrease && n < now) return `${STORES[field].name} düşürmeye şu an izin vermiyor`;
  if (field === 'trendyol' && (now - n) / now > TY_MAX_DROP) return 'Yüzde 70’ten fazla düşerse Trendyol ürünü kilitler';
  return null;
}

/** Kaydı durduran ilk sorun: { unit, field, text } */
export function firstProblem(units, draft) {
  for (const unit of units) {
    for (const field of ['stock', ...STORE_IDS]) {
      const text = fieldProblem(unit, draft, field);
      if (text) return { unit, field, text };
    }
  }
  return null;
}

/**
 * Önizleme: her mağazada ne kaçtan kaça değişecek. Aynı değişiklik birkaç seçenekte
 * varsa tek satırdır. `fresh` mağazadan az önce okunan değerlerdir (bkz. toItems).
 * → [{ store, changes: [{ kind, from, to, names, ratio, big }] }]
 */
export function previewStores(units, draft, fresh = []) {
  const changed = units.filter((u) => isUnitChanged(u, draft));
  return STORE_IDS.filter((s) => changed.some((u) => u[s])).map((store) => {
    const rows = new Map();
    const add = (u, kind, to) => {
      const now = fresh.find((f) => f.channel === store && f.listingId === u[store].id && f.kind === kind);
      const from = now ? now.now : u[store][kind];
      if (same(from, to)) return; // mağazada zaten bu değer var, gönderilmez
      const key = `${kind}:${from}:${to}`;
      const ratio = kind === 'price' && from > 0 ? Math.abs(to - from) / from : 0;
      if (!rows.has(key)) rows.set(key, { kind, from, to, names: [], ratio, big: ratio >= BIG_CHANGE });
      rows.get(key).names.push(u.variant || u.code);
    };
    for (const u of changed) if (u[store] && stockChanged(u, draft)) add(u, 'stock', parseStock(draft[u.key].stock));
    for (const u of changed) if (priceChanged(u, draft, store)) add(u, 'price', parsePrice(draft[u.key][store]));
    return { store, changes: [...rows.values()] };
  });
}

/**
 * Sunucuya giden istek. `seen` ekranda görülen MAĞAZA değeridir: sunucu mağazadakiyle
 * karşılaştırır, farklıysa göndermeden sorar. `fresh` o sorudan sonraki güncel değerler.
 */
export function toItems(units, draft, fresh = []) {
  return units.filter((u) => isUnitChanged(u, draft)).map((u) => {
    const item = { trendyolId: u.trendyol?.id ?? null, hepsiburadaId: u.hepsiburada?.id ?? null, seen: {} };
    for (const s of STORE_IDS) {
      if (!u[s]) continue;
      item.seen[s] = { ...u[s].store };
      for (const f of fresh) if (f.channel === s && f.listingId === u[s].id) item.seen[s][f.kind] = f.now;
      if (priceChanged(u, draft, s)) item.prices = { ...item.prices, [s]: parsePrice(draft[u.key][s]) };
    }
    if (stockChanged(u, draft)) item.stock = parseStock(draft[u.key].stock);
    return item;
  });
}

/** "Bu arada değişmiş" satırları. */
export function changedLines(units, changed) {
  return changed.map((c) => {
    const unit = units.find((u) => u[c.channel]?.id === c.listingId);
    const who = units.length > 1 && unit?.variant ? `${unit.variant}: ` : '';
    const value = (v) => (v === null ? 'boş' : c.kind === 'stock' ? String(v) : money(v));
    return `${who}${STORES[c.channel].at} ${c.kind === 'stock' ? 'stok' : 'fiyat'} ${value(c.seen)} değil, ${value(c.now)}.`;
  });
}

/** Bütün seçeneklerin fiyatı mağaza başına aynı mı ("hepsine uygula" açık başlasın mı)? */
export function samePrices(units) {
  return STORE_IDS.every((s) => {
    const prices = units.map((u) => u[s]?.price).filter((p) => p !== undefined && p !== null);
    return prices.every((p) => same(p, prices[0]));
  });
}

/** Alan yazımı; `all` iken fiyat, o mağazada ilanı olan bütün seçeneklere yazılır. */
export function writeField(draft, units, unit, field, text, all) {
  const targets = field !== 'stock' && all ? units.filter((u) => u[field]) : [unit];
  const next = { ...draft };
  for (const u of targets) next[u.key] = { ...next[u.key], [field]: text };
  return next;
}

/** "Hepsine uygula" değişince: açılınca seçilidekini yay, kapanınca diğerlerinden sil. */
export function toggleAll(draft, units, unit, on) {
  const next = { ...draft };
  for (const u of units) {
    if (u.key === unit.key) continue;
    const rest = { ...next[u.key] };
    for (const s of STORE_IDS) {
      delete rest[s];
      const typed = draft[unit.key]?.[s];
      if (on && typed !== undefined && u[s]) rest[s] = typed;
    }
    if (Object.keys(rest).length > 0) next[u.key] = rest; else delete next[u.key];
  }
  return next;
}
