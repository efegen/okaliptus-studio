// Stok ve fiyat ekranının hesapları (saf fonksiyonlar, ağ yok).
//
// Sunucu iki mağazanın ilanlarını ayrı ayrı döner; burada ekrandaki satırlara dönüşür:
//   birim (unit)  = bir ilan, eşi varsa eşiyle birlikte
//   ürün (family) = aynı ürünün seçenekleri (renk, koku, boy…)
// Ürünün çatısı Trendyol'dur: Hepsiburada grubundan bir seçenek bile eşleşince grubun
// kalanı da o Trendyol ürününün altında durur. Hiç eşleşmemişse kendi başına üründür.

export const STORES = {
  trendyol: { name: 'Trendyol', short: 'TY', at: 'Trendyol’da', of: 'Trendyol’daki', tone: 'ty' },
  hepsiburada: { name: 'Hepsiburada', short: 'HB', at: 'Hepsiburada’da', of: 'Hepsiburada’daki', tone: 'hb' },
};
export const STORE_IDS = ['trendyol', 'hepsiburada'];
export const otherStore = (s) => (s === 'trendyol' ? 'hepsiburada' : 'trendyol');

// Seçenek türüne göre sözcükler: { n: yalın, i: -i, of: -in, at: -de, B: başlık, this: "bu …" }
const VARIANT_WORDS = {
  renk: { n: 'renk', i: 'rengi', of: 'rengin', at: 'renkte', B: 'Renk', this: 'Bu rengin' },
  koku: { n: 'koku', i: 'kokuyu', of: 'kokunun', at: 'kokuda', B: 'Koku', this: 'Bu kokunun' },
  boy: { n: 'boy', i: 'boyu', of: 'boyun', at: 'boyda', B: 'Boy', this: 'Bu boyun' },
  secenek: { n: 'seçenek', i: 'seçeneği', of: 'seçeneğin', at: 'seçenekte', B: 'Seçenek', this: 'Bu seçeneğin' },
};
export const variantWords = (type) => VARIANT_WORDS[type] || VARIANT_WORDS.secenek;

export const LOW_STOCK = 4;

export const KINDS = ['stock', 'price'];
/** Bir ilanın değerine ait son gönderim (yoksa null). Bkz. sunucu listUpdates. */
export const updateOf = (listing, kind) => listing?.updates?.[kind] ?? null;
const inStatus = (unit, test) => STORE_IDS.some((s) => KINDS.some((k) => test(updateOf(unit[s], k)?.status)));
export const isSending = (unit) => inStatus(unit, (s) => s === 'pending');
export const isTroubled = (unit) => inStatus(unit, (s) => s === 'rejected' || s === 'unconfirmed');
/** Listede "Sorunlu": bir gönderim takılmış ya da iki mağazanın adedi farklı. */
export const needsLook = (unit) => unit.differs || isTroubled(unit);

export const lower = (s) => String(s ?? '').toLocaleLowerCase('tr-TR');
// Arama ve benzerlik için: büyük/küçük harf ve Türkçe harf farkı gözetmez ("BUH-SIY" ~ "buh-siy").
const fold = (s) => lower(s).replace(/ı/g, 'i').normalize('NFD').replace(/[\u0300-\u036f]/g, '');

/** ₺349 · ₺449,99 · ₺2.199 */
export function money(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '';
  const n = Number(value);
  return '₺' + n.toLocaleString('tr-TR', {
    minimumFractionDigits: Number.isInteger(n) ? 0 : 2,
    maximumFractionDigits: 2,
  });
}

const listingKey = (channel, id) => `${channel}:${id}`;
export const isOpen = (listing) => Boolean(listing) && !listing.closed;
const sells = (listing) => isOpen(listing) && listing.stock > 0;

/** İlanın kendi adı: başlık yoksa stok kodu (HB bazı ilanların adını vermez). */
export function listingName(listing) {
  const base = listing.title || listing.stockCode || listing.id;
  return listing.title && listing.variant && !lower(base).includes(lower(listing.variant))
    ? `${base}, ${lower(listing.variant)}`
    : base;
}

function makeUnit(listing, partner, link, single) {
  const ty = listing.channel === 'trendyol' ? listing : partner;
  const hb = listing.channel === 'hepsiburada' ? listing : partner;
  const face = ty || hb; // eşleşince ad ve fotoğraf Trendyol'dan gelir
  const differs = Boolean(ty && hb) && ty.stock !== hb.stock;
  return {
    key: listingKey(face.channel, face.id),
    status: link ? 'linked' : single ? 'single' : 'open',
    linkId: link?.id ?? null,
    store: face.channel,
    trendyol: ty || null,
    hepsiburada: hb || null,
    name: listingName(face),
    title: face.title || face.stockCode || face.id,
    nameless: !face.title,
    variant: face.variant || hb?.variant || null,
    variantType: face.variantType || hb?.variantType || null,
    code: face.stockCode || face.id,
    imageUrl: ty?.imageUrl || hb?.imageUrl || null,
    differs,
    // Adetler farklıyken tek sayı gerekirse düşük olan: elde olduğundan fazlasını söyleme.
    stock: ty && hb ? Math.min(ty.stock, hb.stock) : face.stock,
    selling: sells(ty) || sells(hb),
  };
}

/** Bir birimin mağaza bazında satışta olup olmadığı ('hepsi' → herhangi biri). */
export function isSelling(unit, scope = 'hepsi') {
  return scope === 'hepsi' ? unit.selling : sells(unit[scope]);
}

export const isLow = (unit) => {
  const stocks = STORE_IDS.map((s) => unit[s]?.stock).filter((n) => n > 0);
  return stocks.length > 0 && Math.min(...stocks) <= LOW_STOCK;
};

// Gönderim sürerken ekranda yeni değer görünür; mağazadaki gerçek değer `store` altında durur.
function withUpdates(listings, updates) {
  const byListing = new Map();
  for (const u of updates) {
    const key = listingKey(u.channel, u.listingId);
    byListing.set(key, { ...byListing.get(key), [u.kind]: u });
  }
  return listings.map((l) => {
    const mine = byListing.get(listingKey(l.channel, l.id));
    const next = (kind, value) => (mine?.[kind]?.status === 'pending' ? mine[kind].to : value);
    return { ...l, store: { stock: l.stock, price: l.price }, stock: next('stock', l.stock), price: next('price', l.price), updates: mine };
  });
}

export function buildModel(data) {
  const listings = withUpdates(data?.listings ?? [], data?.updates ?? []);
  const byKey = new Map(listings.map((l) => [listingKey(l.channel, l.id), l]));
  const singles = new Set((data?.singles ?? []).map((s) => listingKey(s.channel, s.id)));
  const linkOf = new Map();
  for (const link of data?.links ?? []) {
    const ty = byKey.get(listingKey('trendyol', link.trendyolId));
    const hb = byKey.get(listingKey('hepsiburada', link.hepsiburadaId));
    // Eşlerden biri mağazada artık yoksa bağ ekranda yok sayılır; ilan dönünce geri gelir.
    if (!ty || !hb) continue;
    linkOf.set(listingKey('trendyol', ty.id), { link, partner: hb });
    linkOf.set(listingKey('hepsiburada', hb.id), { link, partner: ty });
  }

  const units = [];
  for (const l of listings) {
    const key = listingKey(l.channel, l.id);
    const hit = linkOf.get(key);
    if (hit && l.channel === 'hepsiburada') continue; // Trendyol eşinin satırında
    units.push(makeUnit(l, hit?.partner, hit?.link, singles.has(key)));
  }

  // Hepsiburada grubu → en çok eşinin bulunduğu Trendyol grubu
  const votes = new Map();
  for (const u of units) {
    if (u.status !== 'linked') continue;
    const group = u.hepsiburada.group;
    if (!votes.has(group)) votes.set(group, new Map());
    const m = votes.get(group);
    m.set(u.trendyol.group, (m.get(u.trendyol.group) || 0) + 1);
  }
  const homeOf = new Map(
    [...votes].map(([group, m]) => [group, [...m].sort((a, b) => b[1] - a[1])[0][0]]),
  );

  const families = new Map();
  for (const u of units) {
    const home = u.trendyol ? u.trendyol.group : homeOf.get(u.hepsiburada.group);
    const key = home !== undefined ? `t:${home}` : `h:${u.hepsiburada.group}`;
    u.family = key;
    if (!families.has(key)) families.set(key, { key, units: [] });
    families.get(key).units.push(u);
  }
  for (const f of families.values()) {
    f.units.sort((a, b) => Number(b.selling) - Number(a.selling));
    const face = f.units.find((u) => u.trendyol) || f.units[0];
    f.name = f.units.length > 1 ? face.title : face.name;
    f.words = variantWords(f.units.find((u) => u.variantType)?.variantType);
    f.imageUrl = (f.units.find((u) => u.selling && u.imageUrl) || f.units.find((u) => u.imageUrl))?.imageUrl || null;
    f.store = face.store;
  }
  const order = [...families.values()].sort(
    (a, b) => a.name.localeCompare(b.name, 'tr') || a.key.localeCompare(b.key),
  );
  return { units, families: order, byFamily: families };
}

/** İlanı içeren birim (eşleşince/ayrılınca anahtarı değişse de bulunur). */
export function findUnit(model, ref) {
  if (!ref) return null;
  return model.units.find((u) => u[ref.channel]?.id === ref.id) || null;
}

export const unitRef = (u) => ({ channel: u.store, id: u[u.store].id });

export function matchesQuery(unit, q) {
  const needle = fold(q).trim();
  if (!needle) return true;
  const hay = STORE_IDS.map((s) => unit[s])
    .filter(Boolean)
    .map((l) => [listingName(l), l.variant, l.stockCode, l.barcode].filter(Boolean).join(' '))
    .join(' ');
  const text = fold(hay);
  return needle.split(/\s+/).every((word) => text.includes(word));
}

// ─── Eş önerisi ──────────────────────────────────────────────────────────────
// Yalnız sıralama ve "Aynı ürün mü?" sorusu içindir; hiçbir şey kendiliğinden eşleşmez.

const code = (s) => fold(s).replace(/[^a-z0-9]/g, '');
const STOP = new Set(['ve', 'ile', 'icin', 'adet', 'renk', 'okaliptus', 'yoga', 'li', 'lu']);
const words = (s) => new Set(fold(s).split(/[^a-z0-9]+/).filter((w) => w.length > 1 && !STOP.has(w)));

function overlap(a, b) {
  if (a.size === 0 || b.size === 0) return 0;
  let hit = 0;
  for (const w of a) if (b.has(w)) hit += 1;
  return hit / Math.min(a.size, b.size);
}

/** İki ilanın aynı ürün olma ihtimali (0–100) ve ekranda yazılacak nedeni. */
export function similarity(a, b) {
  if (a.barcode && b.barcode && code(a.barcode) === code(b.barcode)) return { score: 100, why: 'Barkodları aynı' };
  if (a.stockCode && b.stockCode && code(a.stockCode).length >= 4 && code(a.stockCode) === code(b.stockCode)) {
    return { score: 95, why: 'Stok kodları aynı' };
  }
  const names = overlap(words(a.title), words(b.title));
  const va = fold(a.variant);
  const vb = fold(b.variant);
  if (va && vb) {
    if (va === vb) return { score: Math.round(40 + names * 45), why: names >= 0.5 ? 'Adı ve seçeneği benziyor' : null };
    const near = overlap(words(a.variant), words(b.variant)) >= 1; // "Mavi" ↔ "Açık Mavi"
    return { score: Math.round(names * 45 + (near ? 10 : 0)), why: null };
  }
  return { score: Math.round(names * 80), why: names >= 0.6 ? 'Adları benziyor' : null };
}

/** Diğer mağazada eşi olmayan ilanlar, en olası olan başta. */
export function candidatesFor(model, unit) {
  const mine = unit[unit.store];
  const store = otherStore(unit.store);
  return model.units
    .filter((u) => u.status !== 'linked' && u.store === store)
    .map((u) => ({ unit: u, ...similarity(mine, u[store]) }))
    .sort(
      (a, b) =>
        Number(a.unit.status === 'single') - Number(b.unit.status === 'single')
        || b.score - a.score
        || Number(b.unit.selling) - Number(a.unit.selling)
        || a.unit.name.localeCompare(b.unit.name, 'tr'),
    );
}

/** "Aynı ürün mü?" diye sorulacak kadar açık ara olası tek aday; yoksa null (liste açılır). */
export function suggestionFor(model, unit) {
  const [first, second] = candidatesFor(model, unit).filter((c) => c.unit.status === 'open');
  if (!first || !first.why) return null;
  if (second && second.score >= first.score) return null;
  return first;
}
