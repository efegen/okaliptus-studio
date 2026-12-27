// Göndermeden önceki son ekran: hangi mağazada ne, kaçtan kaça değişecek.
//
// Mağazalara yazan tek düğme buradaki "Gönder"dir. Büyük fiyat değişikliği ve satıştan
// kalkacak stok ilgili satırda uyarılır. Mağazadaki değer bu arada değişmişse pencere
// açık kalır, yeni değerlerle bir kez daha sorar.

import React from 'react';
import { Drawer } from 'vaul';
import { STORES, money } from './stockPriceModel';
import { StkIcon, StoreDot } from './parts';

const show = (kind, value) => (kind === 'price' ? money(value) || 'Yok' : String(value));

function warning(change) {
  if (change.kind === 'stock') return change.to === 0 ? 'Satıştan kalkar' : null;
  return change.big ? `Yüzde ${Math.round(change.ratio * 100)} ${change.to < change.from ? 'düşüyor' : 'artıyor'}, doğru mu?` : null;
}

function Change({ change, total, words }) {
  const warn = warning(change);
  const who = total === 1 ? null
    : change.names.length === total ? `${total} ${words.of} hepsi` : change.names.join(', ');
  return (
    <li>
      <span className="stk-prev-what">
        <strong>{change.kind === 'stock' ? 'Stok' : 'Fiyat'}</strong>
        {who && <span>{who}</span>}
        {warn && <span className="stk-warn">{warn}</span>}
      </span>
      <span className="stk-prev-values">
        <s aria-label={`Önceki ${show(change.kind, change.from)}`}>{show(change.kind, change.from)}</s>
        <StkIcon.Right />
        <b aria-label={`Yeni ${show(change.kind, change.to)}`}>{show(change.kind, change.to)}</b>
      </span>
    </li>
  );
}

/** preview: { name, stores: previewStores(…), total, words, moved: [satır] | null } ya da null */
export function PreviewSheet({ preview, saving, error, onClose, onSend }) {
  const portal = React.useMemo(() => document.getElementById('mobile-palette-root'), []);
  // Kapanış animasyonu sürerken içerik boşalmasın.
  const last = React.useRef(null);
  if (preview) last.current = preview;
  const p = preview || last.current;

  return (
    <Drawer.Root open={Boolean(preview)} onOpenChange={(next) => { if (!next && !saving) onClose(); }} dismissible={!saving}
      shouldScaleBackground={false} repositionInputs={false}>
      <Drawer.Portal container={portal || undefined}>
        <Drawer.Overlay className="mobile-lsheet-overlay" />
        <Drawer.Content className="mobile-lsheet-content stk-sheet">
          <Drawer.Handle className="mobile-lsheet-handle" />
          {p && (
            <>
              <div className="stk-sheet-head">
                <div>
                  <Drawer.Title className="stk-sheet-title">{p.moved ? 'Bu arada mağazada değişmiş' : 'Bunlar gönderilecek'}</Drawer.Title>
                  <Drawer.Description className="stk-sheet-sub">{p.name}</Drawer.Description>
                </div>
              </div>
              {p.moved && (
                <div className="stk-prev-moved">
                  {p.moved.map((line) => <p key={line}>{line}</p>)}
                  <p>Henüz hiçbir şey gönderilmedi.</p>
                </div>
              )}
              <div className="stk-prev">
                {p.stores.map(({ store, changes }) => (
                  <section key={store} aria-label={STORES[store].name}>
                    <h3><StoreDot store={store} />{STORES[store].name}</h3>
                    {changes.length === 0
                      ? <p>Değişiklik yok</p>
                      : <ul>{changes.map((c) => <Change key={`${c.kind}:${c.from}:${c.to}`} change={c} total={p.total} words={p.words} />)}</ul>}
                  </section>
                ))}
              </div>
              {error && <p className="stk-error" role="alert">{error}</p>}
              <div className="stk-sheet-actions">
                <button type="button" className="stk-btn" disabled={saving} onClick={onClose}>Düzenlemeye dön</button>
                <button type="button" className="stk-btn is-dark" disabled={saving} onClick={onSend}>
                  {saving ? 'Gönderiliyor…' : p.moved ? 'Yine de gönder' : 'Gönder'}
                </button>
              </div>
            </>
          )}
        </Drawer.Content>
      </Drawer.Portal>
    </Drawer.Root>
  );
}
