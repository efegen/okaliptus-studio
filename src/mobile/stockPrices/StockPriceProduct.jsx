// Ürün sayfası ("Ürün 1" tasarımı): büyük fotoğraf, seçenekler, seçili seçeneğin
// stoğu ve iki mağazadaki fiyatı. Listenin üstünde tam ekran durur; geri dönünce liste
// kaldığı yerdedir. Stok ve fiyat YALNIZ burada düzenlenir (kurallar stockPriceDraft.js).
//
// Her mağazanın altında kendi durum satırı vardır: gönderiliyor, güncellendi (değer
// mağazadan geri okununca), kabul edilmedi + neden, henüz yansımadı.

import React from 'react';
import { KINDS, STORES, STORE_IDS, isOpen, isSending, money, updateOf, variantWords } from './stockPriceModel';
import {
  bigPriceChanges,
  changedLines,
  cleanPrice,
  cleanStock,
  fieldProblem,
  fieldText,
  firstProblem,
  isFieldChanged,
  isUnitChanged,
  parseStock,
  priceText,
  samePrices,
  toItems,
  toggleAll,
  writeField,
} from './stockPriceDraft';
import { Photo, StkIcon, StoreDot } from './parts';

const KIND_NAME = { stock: 'Stok', price: 'Fiyat' };
const clock = (iso) => {
  const d = new Date(iso);
  const time = d.toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' }).replace(':', '.');
  return d.toDateString() === new Date().toDateString() ? time : `dün ${time}`;
};

// Eşleşmemiş aynı renk iki kez durabilir (biri Trendyol, biri Hepsiburada ilanı):
// `mixed` iken hangi mağazanın ilanı olduğu yazılır.
function badge(unit, mixed) {
  const states = STORE_IDS.flatMap((s) => KINDS.map((k) => updateOf(unit[s], k)?.status));
  if (states.includes('rejected')) return 'Kabul yok';
  if (states.includes('unconfirmed')) return 'Yansımadı';
  if (!unit.selling) return null;
  if (unit.differs) return 'Farklı';
  if (unit.status === 'open') return mixed ? `Yalnız ${STORES[unit.store].short}` : 'Eşi yok';
  const closed = STORE_IDS.find((s) => unit[s] && !isOpen(unit[s]));
  return closed ? `${STORES[closed].short} kapalı` : null;
}

function VariantStrip({ units, draft, selected, label, onSelect }) {
  const ref = React.useRef(null);
  const mixed = STORE_IDS.every((s) => units.some((u) => u[s]));
  // İlk açılışta seçili seçenek görünür olsun (şerit uzun olabilir).
  React.useLayoutEffect(() => {
    const el = ref.current?.querySelector('[aria-pressed="true"]');
    if (el && ref.current) ref.current.scrollLeft = Math.max(0, el.offsetLeft - 150);
  }, []);
  return (
    <div className="stk-strip" role="group" aria-label={label} ref={ref}>
      {units.map((u) => {
        const on = u.key === selected.key;
        const b = badge(u, mixed);
        const edited = isFieldChanged(u, draft, 'stock');
        const n = edited ? parseStock(fieldText(u, draft, 'stock')) : u.stock;
        const count = isSending(u) ? 'Gidiyor…'
          : !edited && u.differs ? `${u.trendyol.stock} / ${u.hepsiburada.stock}`
            : n === null ? '?' : n > 0 ? `${n} adet` : 'Tükendi';
        return (
          <button key={u.key} type="button" aria-pressed={on} className={`stk-var${on ? ' is-on' : ''}${u.selling || edited ? '' : ' is-off'}`} onClick={() => onSelect(u)}>
            <span className="stk-var-photo">
              <Photo src={u.imageUrl} className="is-var" />
              {isUnitChanged(u, draft) && <span className="stk-var-mark" role="img" aria-label="Değişti" />}
            </span>
            <span className="stk-var-name">{u.variant || u.code}</span>
            <span className={`stk-var-count${edited ? ' is-edited' : ''}`}>{count}</span>
            {b && <span className="stk-var-badge">{b}</span>}
          </button>
        );
      })}
    </div>
  );
}

/** Seçili seçeneğin bir mağazadaki gönderimleri. Stok ve fiyat aynı durumdaysa tek satır. */
function StoreStatus({ listing, editable, busy, onResend, onDismiss, onRefresh }) {
  const updates = KINDS.map((k) => updateOf(listing, k)).filter(Boolean);
  const names = (list) => (list.length > 1 ? 'Stok ve fiyat' : KIND_NAME[list[0].kind]);
  const pending = updates.filter((u) => u.status === 'pending');
  const applied = updates.filter((u) => u.status === 'applied');
  const troubled = updates.filter((u) => u.status === 'rejected' || u.status === 'unconfirmed');
  if (updates.length === 0) return null;
  return (
    <div className="stk-status" role="status">
      {pending.length > 0 && <p><span className="stk-dotspin" aria-hidden="true" />{names(pending)} gönderiliyor…</p>}
      {applied.length > 0 && (
        <p className="is-ok"><StkIcon.Check size={14} />{names(applied)} güncellendi, {clock(applied.map((u) => u.settledAt).sort().at(-1))}</p>
      )}
      {troubled.map((u) => {
        const rejected = u.status === 'rejected';
        const want = u.kind === 'stock' ? `${u.to} adet` : money(u.to);
        const already = listing.store[u.kind] === u.to; // değer yazılmış ama ilan kilitlenmiş olabilir
        return (
          <div key={u.id} className={rejected ? 'is-bad' : 'is-late'}>
            <p>{rejected ? `${KIND_NAME[u.kind]} kabul edilmedi (${want}): “${u.reason}”` : `${KIND_NAME[u.kind]} henüz yansımadı (${want})`}</p>
            <span>
              {rejected
                ? editable && !already && <button type="button" disabled={busy} onClick={() => onResend(u)}>Yeniden gönder</button>
                : <button type="button" disabled={busy} onClick={onRefresh}>Tekrar bak</button>}
              <button type="button" disabled={busy} onClick={() => onDismiss(u)}>{rejected && !already ? 'Eskisi kalsın' : 'Tamam'}</button>
            </span>
          </div>
        );
      })}
    </div>
  );
}

function StockRow({ unit, draft, editable, onType }) {
  const paired = Boolean(unit.trendyol && unit.hepsiburada);
  const text = fieldText(unit, draft, 'stock');
  const n = parseStock(text);
  const edited = isFieldChanged(unit, draft, 'stock');
  const problem = fieldProblem(unit, draft, 'stock');

  let note = paired ? 'İki mağazada da aynı' : `${STORES[unit.store].at} yazan`;
  let warn = false;
  if (editable) note = paired ? 'İki mağazaya da yazılır' : `Yalnız ${STORES[unit.store].name}’${unit.store === 'trendyol' ? 'a' : 'ya'} yazılır`;
  if (unit.differs && !edited) { note = 'Mağazalarda farklı yazıyor'; warn = true; }
  if (edited && n === 0) { note = paired ? 'Sıfır olunca iki mağazada da satıştan kalkar' : 'Sıfır olunca satıştan kalkar'; warn = true; } else if (edited && !unit.differs) note = `Şu an ${unit.stock}`;

  const step = (by) => onType('stock', String(Math.max(0, Math.min(20000, (n ?? 0) + by))));
  return (
    <div className={`stk-box-row${unit.differs ? ' is-stack' : ''}`}>
      <div className="stk-box-line">
        <span className="stk-box-label">
          <strong>Stok</strong>
          <span className={problem ? 'stk-bad' : warn ? 'stk-warn' : undefined}>{problem || note}</span>
        </span>
        {editable ? (
          <span className="stk-stepper">
            <button type="button" aria-label="Azalt" disabled={!n} onClick={() => step(-1)}><StkIcon.Minus /></button>
            <input type="text" inputMode="numeric" aria-label="Stok" value={text} onFocus={(e) => e.target.select()} onChange={(e) => onType('stock', cleanStock(e.target.value))} />
            <button type="button" aria-label="Artır" onClick={() => step(1)}><StkIcon.Plus /></button>
          </span>
        ) : !unit.differs && <b className="stk-box-stock">{unit.stock}</b>}
      </div>
      {unit.differs && (
        <div className="stk-two" role="group" aria-label="Hangi adet doğru">
          {STORE_IDS.map((s) => {
            const value = String(unit[s].stock);
            const inside = <><b>{value}</b><span>{STORES[s].at} yazan</span></>;
            return editable
              ? <button key={s} type="button" aria-pressed={edited && text === value} className="stk-two-cell" onClick={() => onType('stock', value)}>{inside}</button>
              : <span key={s} className="stk-two-cell">{inside}</span>;
          })}
        </div>
      )}
    </div>
  );
}

function PriceRow({ unit, store, draft, editable, onType, onMatch, ...status }) {
  const l = unit[store];
  const s = STORES[store];
  const closed = l && !isOpen(l);
  const edited = isFieldChanged(unit, draft, store);
  const problem = fieldProblem(unit, draft, store);
  return (
    <div className="stk-box-row is-stack">
      <div className="stk-box-line">
        <span className="stk-box-label">
          <strong><StoreDot store={store} />{s.name}{l ? ' fiyatı' : ''}</strong>
          {!l && <span>{unit.status === 'single' ? 'Burada satmıyorsun' : 'Eşi seçilmedi'}</span>}
          {problem ? <span className="stk-bad">{problem}</span>
            : edited ? <span>Şu an {money(l.price) || 'fiyat yok'}</span>
              : closed ? <span className="stk-warn">{l.locked ? 'Mağaza ilanı kilitlemiş' : 'Satışa kapalı'}</span>
                : l?.url && <a href={l.url} target="_blank" rel="noreferrer" aria-label={`${s.at} ilanı gör`}>İlanı gör<StkIcon.Out /></a>}
        </span>
        {!l && <button type="button" className="stk-match is-big" onClick={onMatch}>Eşini seç</button>}
        {l && !editable && <b className="stk-box-price">{money(l.price) || 'Fiyat yok'}</b>}
        {l && editable && (
          <label className={`stk-price${problem ? ' is-bad' : ''}`}>
            <span aria-hidden="true">₺</span>
            <input type="text" inputMode="decimal" aria-label={`${s.name} fiyatı`} value={fieldText(unit, draft, store)}
              onFocus={(e) => e.target.select()} onChange={(e) => onType(store, cleanPrice(e.target.value))} />
          </label>
        )}
      </div>
      {l && <StoreStatus listing={l} editable={editable} {...status} />}
    </div>
  );
}

const percent = (ratio) => Math.round(ratio * 100);

export function StockPriceProduct({ family, unit, editable, busy, onSelect, onBack, onMatch, onUnlink, onSave, onDismiss, onRefresh }) {
  const units = family.units;
  const many = units.length > 1;
  const words = variantWords(unit.variantType || units.find((u) => u.variantType)?.variantType);
  const [draft, setDraft] = React.useState({});
  const [all, setAll] = React.useState(() => many && samePrices(units));
  const [ask, setAsk] = React.useState(null); // { kind: 'leave' | 'price' | 'changed', … }
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState(null);

  const changed = units.filter((u) => isUnitChanged(u, draft));
  const dirty = changed.length > 0;
  const problem = firstProblem(units, draft);
  const priced = units.filter((u) => STORE_IDS.some((s) => u[s])).length;

  function type(field, text) {
    setDraft(writeField(draft, units, unit, field, text, all));
    setAsk(null);
    setError(null);
  }
  // Kaydedilmemiş değişiklik varken sayfadan ayrılan her yol önce sorar.
  const leave = (go) => () => (dirty ? setAsk({ kind: 'leave', go }) : go());

  async function submit(nextDraft, { sure = false, fresh = [] } = {}) {
    const targets = units.filter((u) => isUnitChanged(u, nextDraft));
    if (targets.length === 0 || saving) return;
    const big = bigPriceChanges(units, nextDraft);
    if (!sure && big.length > 0) {
      setAsk({ kind: 'price', big });
      return;
    }
    setAsk(null);
    setError(null);
    setSaving(true);
    try {
      const result = await onSave(toItems(units, nextDraft, fresh));
      if (result.status === 'changed') setAsk({ kind: 'changed', changed: result.changed });
      else setDraft((d) => Object.fromEntries(Object.entries(d).filter(([k]) => !targets.some((u) => u.key === k))));
    } catch (err) {
      setError(err?.message || 'Gönderilemedi. Tekrar dene.');
    } finally {
      setSaving(false);
    }
  }

  function resend(update) {
    const field = update.kind === 'stock' ? 'stock' : update.channel;
    const next = writeField(draft, units, unit, field, update.kind === 'stock' ? String(update.to) : priceText(update.to), false);
    setDraft(next);
    submit(next, { sure: true });
  }

  const question = ask && {
    leave: () => ({
      title: 'Değişiklikleri kaydetmedin',
      lines: ['Devam edersen yazdıkların silinir.'],
      yes: ['Kaydetmeden devam et', () => { setDraft({}); setAsk(null); ask.go(); }],
      no: 'Düzenlemeye dön',
    }),
    price: () => ({
      title: `Fiyat yüzde ${percent(ask.big[0].ratio)} ${ask.big[0].to < ask.big[0].from ? 'düşüyor' : 'artıyor'}, doğru mu?`,
      lines: ask.big.map((c) => `${STORES[c.store].at} ${money(c.from)} yerine ${money(c.to)} olacak.`),
      yes: ['Evet, kaydet', () => submit(draft, { sure: true })],
      no: 'Düzelt',
    }),
    changed: () => ({
      title: 'Bu arada mağazada değişmiş',
      lines: [...changedLines(units, ask.changed), 'Henüz hiçbir şey gönderilmedi.'],
      yes: ['Yine de kaydet', () => submit(draft, { sure: true, fresh: ask.changed })],
      no: 'Düzenlemeye dön',
    }),
  }[ask.kind]();

  const bar = editable && (dirty || saving || question || error);
  const sub = [many ? unit.variant : null, unit.code].filter(Boolean).join(', ');
  const emptyText = unit.nameless
    ? 'Adı ve fotoğrafı eşleşince gelir'
    : unit.status === 'linked' ? 'Fotoğrafı yok' : 'Fotoğrafı eşleşince gelir';
  const shared = { unit, draft, editable: editable && !saving, onType: type };

  return (
    <div className={`stk-product${bar ? ' has-bar' : ''}`} role="region" aria-label={family.name}>
      <div className="stk-product-scroll">
        <div className={`stk-hero${unit.imageUrl ? (many ? ' is-many' : '') : ' is-empty'}`}>
          <Photo src={unit.imageUrl} alt={unit.name} width={800} className="is-hero" iconSize={30}>{emptyText}</Photo>
        </div>
        <div className="stk-product-body">
          <div>
            <h1 className="stk-product-title">{many ? family.name : unit.name}</h1>
            <p className="stk-product-sub">{sub}</p>
          </div>
          {many && <VariantStrip units={units} draft={draft} selected={unit} label={words.B} onSelect={onSelect} />}
          <div className="stk-box">
            <StockRow {...shared} />
            {STORE_IDS.map((s) => (
              <PriceRow key={s} {...shared} store={s} busy={busy || saving} onMatch={leave(() => onMatch(unit))}
                onResend={resend} onDismiss={onDismiss} onRefresh={onRefresh} />
            ))}
            {editable && many && priced > 1 && (
              <label className="stk-all">
                <input type="checkbox" checked={all} disabled={saving} onChange={(e) => { setAll(e.target.checked); setDraft(toggleAll(draft, units, unit, e.target.checked)); }} />
                <span>Fiyatı {units.length} {words.of} hepsine uygula</span>
              </label>
            )}
          </div>
          {unit.status === 'linked' && (
            <button type="button" className="stk-textbtn" disabled={busy || saving} onClick={leave(() => onUnlink(unit))}>
              {many ? `${words.this} eşleşmesini kaldır` : 'Eşleşmeyi kaldır'}
            </button>
          )}
        </div>
      </div>
      <button type="button" className="stk-backfab" onClick={leave(onBack)} aria-label="Geri"><StkIcon.Back /></button>

      {bar && (
        <div className="stk-savebar">
          {question ? (
            <div role="alertdialog" aria-label={question.title}>
              <h3>{question.title}</h3>
              {question.lines.map((line) => <p key={line}>{line}</p>)}
              <div className="stk-savebar-row">
                <button type="button" className="stk-btn" onClick={() => setAsk(null)}>{question.no}</button>
                <button type="button" className="stk-btn is-dark" onClick={question.yes[1]}>{question.yes[0]}</button>
              </div>
            </div>
          ) : (
            <>
              {error && <p className="stk-error" role="alert">{error}</p>}
              {!error && problem && !firstProblem([unit], draft) && (
                <p className="stk-error">{problem.unit.variant || problem.unit.name}: {problem.text}</p>
              )}
              <div className="stk-savebar-row">
                <button type="button" className="stk-btn" disabled={saving} onClick={() => { setDraft({}); setError(null); }}>Vazgeç</button>
                <button type="button" className="stk-btn is-dark" disabled={saving || !dirty || Boolean(problem)} onClick={() => submit(draft)}>
                  {saving ? 'Gönderiliyor…' : changed.length > 1 ? `${changed.length} ${words.i} kaydet` : 'Kaydet'}
                </button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
