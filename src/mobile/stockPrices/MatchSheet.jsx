// Eşleştirme penceresi: bir ilanın diğer mağazadaki eşini elle seçmek.
//
// En üstte hep seçilen ürün durur; eşi onun altında aranır ya da sorulur.
// Olası tek bir aday varsa "Aynı ürün mü?" sorusuyla, yoksa arama listesiyle açılır.
// Eşleştirmek mağazalara hiçbir şey yazmaz; stok ve fiyatlar olduğu gibi kalır.

import React from 'react';
import { Drawer } from 'vaul';
import { STORES, candidatesFor, listingName, matchesQuery, money, otherStore, suggestionFor } from './stockPriceModel';
import { Photo, StkIcon, StoreDot } from './parts';

function getMobilePaletteRoot() {
  return typeof document === 'undefined' ? null : document.getElementById('mobile-palette-root');
}

const stockText = (n) => (n > 0 ? `Stok ${n}` : 'Tükendi');

function PairCard({ unit, store, chosen = false }) {
  const l = unit[store];
  return (
    <div className="stk-pair-card">
      <Photo src={l.imageUrl} className="is-pair" iconSize={20} />
      <span className="stk-pair-body">
        <span className="stk-pair-store"><StoreDot store={store} />{STORES[store].name}{chosen && ', seçtiğin ürün'}</span>
        <strong>{listingName(l)}</strong>
        <span className="stk-meta">{[l.title ? l.stockCode : 'Adı mağazadan gelmiyor', stockText(l.stock)].filter(Boolean).join(', ')}</span>
      </span>
      <span className="stk-pair-price">{money(l.price)}</span>
    </div>
  );
}

function MatchBody({ model, unit, busy, error, onClose, onLink, onSingle }) {
  const target = otherStore(unit.store);
  // Pencere her açılışta yeniden kurulur; arkada liste tazelenince seçim değişmez.
  const [picked, setPicked] = React.useState(() => suggestionFor(model, unit));
  const [query, setQuery] = React.useState('');
  const all = React.useMemo(() => (picked ? [] : candidatesFor(model, unit)), [model, unit, picked]);
  const list = all.filter((c) => matchesQuery(c.unit, query));

  return (
    <>
      <div className="stk-sheet-head">
        <div>
          <Drawer.Title className="stk-sheet-title">{picked ? 'Aynı ürün mü?' : 'Eşini seç'}</Drawer.Title>
          <Drawer.Description className="stk-sheet-sub">
            {picked ? 'Eşleştirmek mağazalarda stoğu ve fiyatı değiştirmez.' : `Bu ürünün ${STORES[target].of} ilanını bul.`}
          </Drawer.Description>
        </div>
        <button type="button" className="stk-iconbtn" onClick={onClose} aria-label="Kapat"><StkIcon.Close /></button>
      </div>

      <div className="stk-pair">
        <PairCard store={unit.store} unit={unit} chosen />
        {picked && <PairCard store={target} unit={picked.unit} />}
      </div>

      {picked ? (
        <>
          {picked.why && <p className="stk-why"><StkIcon.Check size={16} />{picked.why}</p>}
          {error && <p className="stk-error" role="alert">{error}</p>}
          <div className="stk-sheet-actions">
            <button type="button" className="stk-btn" disabled={busy} onClick={() => setPicked(null)}>Başka ürün seç</button>
            <button type="button" className="stk-btn is-dark" disabled={busy} onClick={() => onLink(unit, picked.unit)}>
              {busy ? 'Eşleniyor…' : 'Eşle'}
            </button>
          </div>
        </>
      ) : (
        <>
          <label className="stk-search">
            <StkIcon.Search size={18} />
            <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder={`${STORES[target].at} ara`} aria-label="Eşini ara" />
          </label>
          {error && <p className="stk-error" role="alert">{error}</p>}
          <div className="stk-cands">
            {list.map((c) => {
              const l = c.unit[target];
              return (
                <button key={c.unit.key} type="button" className="stk-cand" onClick={() => setPicked(c)}>
                  <Photo src={c.unit.imageUrl} className="is-cand" />
                  <span className="stk-cand-body">
                    <span>{listingName(l)}</span>
                    <span className="stk-meta">{stockText(l.stock)}</span>
                  </span>
                  <span className="stk-num">{money(l.price)}</span>
                </button>
              );
            })}
            {list.length === 0 && (
              <p className="stk-cands-empty">
                {query.trim() ? `“${query.trim()}” bulunamadı.` : `${STORES[target].at} eşleşmemiş ürün kalmadı.`}
              </p>
            )}
          </div>
        </>
      )}
      {unit.status !== 'single' && (
        <button type="button" className="stk-textbtn" disabled={busy} onClick={() => onSingle(unit)}>
          Yalnız {STORES[unit.store].at} satıyorum
        </button>
      )}
    </>
  );
}

export function MatchSheet({ unit, onClose, ...rest }) {
  const portal = React.useMemo(getMobilePaletteRoot, []);
  // Kapanış animasyonu sürerken içerik boşalmasın diye son açılan birim tutulur.
  const last = React.useRef(null);
  if (unit) last.current = unit;
  const shown = unit || last.current;

  return (
    <Drawer.Root open={Boolean(unit)} onOpenChange={(next) => { if (!next) onClose(); }} shouldScaleBackground={false} repositionInputs={false}>
      <Drawer.Portal container={portal || undefined}>
        <Drawer.Overlay className="mobile-lsheet-overlay" />
        <Drawer.Content className="mobile-lsheet-content stk-sheet">
          <Drawer.Handle className="mobile-lsheet-handle" />
          {shown && <MatchBody key={shown.key} {...rest} unit={shown} onClose={onClose} />}
        </Drawer.Content>
      </Drawer.Portal>
    </Drawer.Root>
  );
}
