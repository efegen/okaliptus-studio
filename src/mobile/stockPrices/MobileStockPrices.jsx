// Stok ve fiyat — Trendyol ve Hepsiburada ilanları tek listede (mobil).
// Menü → "Stok ve fiyat". Tasarım: "Studio Stok ve fiyat mobil" canvas'ı, Liste 1 +
// Ürün 1. Hesaplar stockPriceModel.js'te.
//
// Mağazalara yazan tek yol ürün sayfasındaki önizlemenin "Gönder"idir ve Ayarlar → Pazaryeri →
// "Stok ve fiyat gönderme" kapalıyken (varsayılan) ürün sayfası bunu yazar, kutular görünmez. Yenileme
// yalnız okur, eşleştirme panelde durur.
//
// Dokunma kuralı: satır ürün sayfasını açar. Seçenekli üründe ad/fotoğraf sayfayı,
// rakamlar seçenekleri açar. "Eşle" kendi düğmesidir.

import React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  dismissMarketplaceUpdate,
  getMarketplaceProducts,
  linkMarketplaceListings,
  refreshMarketplaceProducts,
  sendMarketplaceChanges,
  setMarketplaceSingle,
  unlinkMarketplaceListings,
} from '../../api';
import { queryKeys } from '../../hooks/queryKeys';
import {
  KINDS,
  STORES,
  STORE_IDS,
  buildModel,
  findUnit,
  isLow,
  isOpen,
  isSelling,
  isSending,
  isTroubled,
  listingName,
  matchesQuery,
  money,
  needsLook,
  otherStore,
  unitRef,
  updateOf,
} from './stockPriceModel';
import { MatchSheet } from './MatchSheet';
import { StockPriceProduct } from './StockPriceProduct';
import { Photo, StkIcon, StoreDot } from './parts';
import './stockPrices.css';

// Ekran açılınca liste bundan eskiyse mağazalar kendiliğinden yeniden okunur.
const STALE_MS = 5 * 60 * 1000;
// Süren bir gönderim varken durum bu sıklıkta sorulur (mağazaya değil, panele).
const PENDING_MS = 3 * 1000;

// `off`: satışta olmayanları da gösterir (eşleşme satıştan bağımsızdır).
const FILTERS = [
  { id: 'look', label: 'Sorunlu', test: needsLook, empty: 'Sorunlu ürün kalmadı' },
  { id: 'open', label: 'Eşleşmeyen', test: (u) => u.status === 'open', empty: 'Eşleşmeyen ürün kalmadı' },
  { id: 'linked', label: 'Eşleşen', test: (u) => u.status === 'linked', off: true, empty: 'Henüz eşleşen ürün yok' },
  { id: 'low', label: 'Azalan', test: isLow, empty: 'Azalan ürün yok' },
];

const timeOf = (iso) => new Date(iso).toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' }).replace(':', '.');

function syncText(at) {
  if (!at) return '';
  const d = new Date(at);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return timeOf(at);
  return `${d.toLocaleDateString('tr-TR', { day: 'numeric', month: 'short' })} ${timeOf(at)}`;
}

/** Bağlı mağazalardan en eski okunanın zamanı (hiç okunmamışsa null). */
function oldestSync(stores) {
  const times = STORE_IDS.filter((s) => stores?.[s]?.configured).map((s) => stores[s].syncedAt);
  if (times.length === 0 || times.some((t) => !t)) return null;
  return times.sort()[0];
}

function PriceCell({ units, store, off, onMatch }) {
  const mine = units.map((u) => u[store]).filter(Boolean);
  if (mine.length > 0) {
    if (!off && mine.every((l) => !isOpen(l))) return <span className="stk-cell is-dim">Kapalı</span>;
    const prices = mine.map((l) => l.price).filter((p) => p !== null);
    if (prices.length === 0) return <span className="stk-cell is-dim">–</span>;
    const min = Math.min(...prices);
    const text = money(min) + (Math.max(...prices) > min ? '+' : '');
    return <span className={`stk-cell${off ? ' is-dim' : ''}${text.length > 6 ? ' is-long' : ''}`}>{text}</span>;
  }
  const open = units.find((u) => u.status === 'open');
  if (!open) return <span className="stk-cell is-dim">Yok</span>;
  if (off) return <span className="stk-cell is-dim">–</span>;
  return (
    <button type="button" className="stk-match" onClick={() => onMatch(open)} aria-label={`${open.name}, ${STORES[store].at} eşini seç`}>
      <span>Eşle</span>
    </button>
  );
}

function PartnerCell({ units, store, off, onMatch }) {
  if (units.every((u) => u[store])) {
    return <span className="stk-cell is-tick" role="img" aria-label="Eşleşti"><StkIcon.Check /></span>;
  }
  return <PriceCell units={units.filter((u) => !u[store])} store={store} off={off} onMatch={onMatch} />;
}

function troubleText(unit) {
  for (const s of STORE_IDS) {
    for (const k of KINDS) {
      const status = updateOf(unit[s], k)?.status;
      if (status === 'rejected') return { text: `${STORES[s].name} kabul etmedi`, tone: 'bad' };
      if (status === 'unconfirmed') return { text: `${STORES[s].at} yansımadı`, tone: 'amber' };
    }
  }
  return null;
}

function rowMeta(unit, { scope, child, off, partner }) {
  if (isSending(unit)) return { text: 'Gönderiliyor…' };
  if (isTroubled(unit)) return troubleText(unit);
  // "Eşleşen" süzgecinde her satır neyle eşleştiğini söyler.
  if (partner && unit.status === 'linked') return { text: listingName(unit.hepsiburada), dot: 'hepsiburada' };
  if (off) return { text: unit.stock > 0 ? 'Satışa kapalı' : 'Tükendi' };
  if (unit.differs) return { text: 'Adetler farklı', tone: 'amber' };
  if (unit.status === 'open' && scope === 'hepsi') return { text: `${STORES[unit.store].name} ilanı`, dot: child ? null : unit.store };
  if (unit.status === 'single') return { text: `Yalnız ${STORES[unit.store].at}` };
  if (unit.nameless) return { text: 'Adı mağazadan gelmiyor' };
  return { text: unit.code };
}

function familyMeta(units, words, off) {
  const differs = units.filter((u) => u.differs).length;
  const trouble = units.filter(isTroubled).length;
  const open = units.filter((u) => u.status === 'open').length;
  if (units.some(isSending)) return { text: 'Gönderiliyor…' };
  if (trouble > 0) return { text: `${trouble} ${words.at} sorun var`, tone: 'bad' };
  if (!off && differs > 0) return { text: `${differs} ${words.at} adet farklı`, tone: 'amber' };
  if (!off && open > 0 && open < units.length) return { text: `${open} ${words.n} eşleşmedi` };
  const only = units.every((u) => u.status === 'single') ? `, yalnız ${STORES[units[0].store].at}` : '';
  return { text: `${units.length} ${words.n}${only}`, dot: open === units.length ? units[0].store : null };
}

function Meta({ meta }) {
  return (
    <span className={`stk-meta${meta.tone ? ` is-${meta.tone}` : ''}`}>
      {meta.dot && <StoreDot store={meta.dot} />}<span>{meta.text}</span>
    </span>
  );
}

function StockCell({ units, scope, off, group, open }) {
  const u = units[0];
  if (!group && scope === 'hepsi' && u.differs) {
    return (
      <span className="stk-stock is-pair">
        {STORE_IDS.map((s) => <span key={s}><StoreDot store={s} label />{u[s].stock}</span>)}
      </span>
    );
  }
  const n = units.reduce((sum, x) => sum + (scope === 'hepsi' ? x.stock : x[scope]?.stock ?? 0), 0);
  const low = !off && !group && n > 0 && isLow(u);
  return (
    <span className={`stk-stock${off ? ' is-dim' : low ? ' is-low' : ''}`}>
      <b>{n}</b>
      {group && <StkIcon.Down className={`stk-chev${open ? ' is-open' : ''}`} />}
    </span>
  );
}

function Row({ units, name, imageUrl, meta, scope, off, child, group, open, onOpen, onToggle, onMatch }) {
  const stores = scope === 'hepsi' ? STORE_IDS : [scope];
  return (
    <div className={`stk-row${child ? ' is-child' : ''}`}>
      <button type="button" className={`stk-hit${group ? ' is-name' : ''}`} onClick={onOpen} aria-label={`${name}, ürün sayfası`} />
      {group && (
        <button type="button" className="stk-hit is-numbers" onClick={onToggle} aria-expanded={open}
          aria-label={`${name}, seçenekleri ${open ? 'gizle' : 'göster'}`} />
      )}
      <span className="stk-row-main">
        <Photo src={imageUrl} className={child ? 'is-child' : 'is-row'} />
        <span className="stk-row-text"><span className="stk-row-name">{name}</span><Meta meta={meta} /></span>
      </span>
      {stores.map((s) => <PriceCell key={s} units={units} store={s} off={off} onMatch={onMatch} />)}
      {scope !== 'hepsi' && <PartnerCell units={units} store={otherStore(scope)} off={off} onMatch={onMatch} />}
      <StockCell units={units} scope={scope} off={off} group={group} open={open} />
    </div>
  );
}

export function MobileStockPrices({ onBack, onOpenSettings, onFullScreen }) {
  const queryClient = useQueryClient();
  const key = queryKeys.marketplaceProducts();
  const query = useQuery({
    queryKey: key,
    queryFn: getMarketplaceProducts,
    staleTime: 30 * 1000,
    refetchInterval: (q) => (q.state.data?.updates?.some((u) => u.status === 'pending') ? PENDING_MS : false),
  });
  const data = query.data;
  const model = React.useMemo(() => buildModel(data), [data]);

  const [scope, setScope] = React.useState('hepsi');
  const [filter, setFilter] = React.useState(null);
  const [search, setSearch] = React.useState(null); // null = arama kapalı
  const [expanded, setExpanded] = React.useState(() => new Set());
  const [showOff, setShowOff] = React.useState(false);
  const [productRef, setProductRef] = React.useState(null); // { channel, id }
  const [matchRef, setMatchRef] = React.useState(null);
  const [toast, setToast] = React.useState(null); // { text, undo? }

  const refresh = useMutation({
    mutationFn: refreshMarketplaceProducts,
    onSettled: () => queryClient.invalidateQueries({ queryKey: key }),
  });
  const autoRefreshed = React.useRef(false);
  const stores = data?.stores;
  const syncedAt = oldestSync(stores);
  React.useEffect(() => {
    if (!stores || autoRefreshed.current) return;
    autoRefreshed.current = true;
    if (!STORE_IDS.some((s) => stores[s].configured)) return;
    if (!syncedAt || Date.now() - new Date(syncedAt).getTime() > STALE_MS) refresh.mutate();
    // Yalnız ekran açılırken bir kez.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stores]);

  React.useEffect(() => {
    if (!toast) return undefined;
    const t = setTimeout(() => setToast(null), toast.undo ? 7000 : 3500);
    return () => clearTimeout(t);
  }, [toast]);

  // Yazma biter bitmez ekranda görünsün; ardından liste sunucudan tazelenir.
  function patch(update) {
    queryClient.setQueryData(key, (old) => (old ? update(old) : old));
    queryClient.invalidateQueries({ queryKey: key });
  }
  const addLink = (link) => patch((old) => ({
    ...old,
    links: [...old.links.filter((l) => l.id !== link.id), link],
    singles: old.singles.filter((s) => !(
      (s.channel === 'trendyol' && s.id === link.trendyolId) || (s.channel === 'hepsiburada' && s.id === link.hepsiburadaId)
    )),
  }));
  const dropLink = (id) => patch((old) => ({ ...old, links: old.links.filter((l) => l.id !== id) }));
  const putSingle = ({ channel, id, single }) => patch((old) => {
    const rest = old.singles.filter((s) => !(s.channel === channel && s.id === id));
    return { ...old, singles: single ? [...rest, { channel, id }] : rest };
  });

  const action = useMutation({ mutationFn: (run) => run() });
  const run = (work, done) => action.mutate(work, {
    onSuccess: done,
    onError: (err) => {
      // Pencere açıkken hata onun içinde yazar; kapalıyken altta.
      if (!matchRef) setToast({ text: err?.message || 'Olmadı, tekrar dene.' });
      queryClient.invalidateQueries({ queryKey: key });
    },
  });

  function link(unit, partner) {
    const ids = {
      trendyolId: (unit.trendyol || partner.trendyol).id,
      hepsiburadaId: (unit.hepsiburada || partner.hepsiburada).id,
    };
    run(() => linkMarketplaceListings(ids), (saved) => {
      addLink(saved);
      setMatchRef(null);
      setToast({
        text: 'Eşleşti',
        undo: () => run(() => unlinkMarketplaceListings(saved.id), () => { dropLink(saved.id); setToast(null); }),
      });
    });
  }

  function unlink(unit) {
    const ids = { trendyolId: unit.trendyol.id, hepsiburadaId: unit.hepsiburada.id };
    run(() => unlinkMarketplaceListings(unit.linkId), () => {
      dropLink(unit.linkId);
      setToast({
        text: 'Eşleşme kaldırıldı',
        undo: () => run(() => linkMarketplaceListings(ids), (saved) => { addLink(saved); setToast(null); }),
      });
    });
  }

  function markSingle(unit) {
    const ref = unitRef(unit);
    run(() => setMarketplaceSingle({ ...ref, single: true }), () => {
      putSingle({ ...ref, single: true });
      setMatchRef(null);
      setToast({
        text: `Yalnız ${STORES[ref.channel].at} satılıyor`,
        undo: () => run(() => setMarketplaceSingle({ ...ref, single: false }), () => { putSingle({ ...ref, single: false }); setToast(null); }),
      });
    });
  }

  // Gönderilen değişiklikler hemen "gönderiliyor" görünür; sonucu sunucu izler.
  async function save(items) {
    const result = await sendMarketplaceChanges(items);
    if (result.status === 'sent') {
      const isNew = (u) => result.updates.some((n) => n.channel === u.channel && n.listingId === u.listingId && n.kind === u.kind);
      patch((old) => ({ ...old, updates: [...(old.updates ?? []).filter((u) => !isNew(u)), ...result.updates] }));
      setToast(null);
    } else {
      queryClient.invalidateQueries({ queryKey: key });
    }
    return result;
  }

  function dismiss(update) {
    run(() => dismissMarketplaceUpdate(update.id), () => {
      patch((old) => ({ ...old, updates: (old.updates ?? []).filter((u) => u.id !== update.id) }));
    });
  }

  function openMatch(unit) {
    action.reset();
    setToast(null);
    setMatchRef(unitRef(unit));
  }

  // ── Liste ────────────────────────────────────────────────────────────────
  const inScope = (u) => scope === 'hepsi' || Boolean(u[scope]);
  const scoped = model.units.filter(inScope);
  const selling = scoped.filter((u) => isSelling(u, scope));
  const activeFilter = FILTERS.find((f) => f.id === filter) || null;
  const q = (search ?? '').trim();
  const partner = filter === 'linked';
  const visible = (u) => (!activeFilter || activeFilter.test(u)) && matchesQuery(u, q);
  const countOf = (s) => model.units.filter((u) => isSelling(u, s)).length;

  function toggle(k) {
    setExpanded((old) => {
      const next = new Set(old);
      if (!next.delete(k)) next.add(k);
      return next;
    });
  }

  function rowsFor(list, off) {
    const inList = new Set(list);
    const out = [];
    for (const family of model.families) {
      const units = family.units.filter((u) => inList.has(u));
      const shown = units.filter(visible);
      if (shown.length === 0) continue;
      const common = { scope, off, onMatch: openMatch };
      if (units.length === 1) {
        const u = shown[0];
        out.push(
          <Row key={u.key} {...common} units={[u]} name={u.name} imageUrl={u.imageUrl} meta={rowMeta(u, { scope, off, partner })}
            onOpen={() => setProductRef(unitRef(u))} />,
        );
        continue;
      }
      const k = `${off ? 'y:' : ''}${family.key}`;
      const open = Boolean(activeFilter || q) || expanded.has(k);
      out.push(
        <Row key={k} {...common} group open={open} units={units} name={family.name} imageUrl={family.imageUrl}
          meta={familyMeta(units, family.words, off)}
          onOpen={() => setProductRef(unitRef(shown[0]))} onToggle={() => toggle(k)} />,
      );
      if (open) {
        for (const u of shown) {
          out.push(
            <Row key={u.key} {...common} child units={[u]} name={u.variant || u.name} imageUrl={u.imageUrl}
              meta={rowMeta(u, { scope, off, child: true, partner })} onOpen={() => setProductRef(unitRef(u))} />,
          );
        }
      }
    }
    return out;
  }

  const rows = rowsFor(selling, false);
  const offUnits = activeFilter && !activeFilter.off ? [] : scoped.filter((u) => !isSelling(u, scope) && visible(u));
  const offOpen = showOff || Boolean(q || activeFilter);
  const failed = refresh.data?.failed ?? [];

  let status = '';
  if (refresh.isPending) status = 'Yenileniyor…';
  else if (refresh.isError) status = 'Yenilenemedi';
  else if (failed.length > 0) {
    status = `${failed.map((s) => STORES[s].name).join(' ve ')} okunamadı`;
  } else if (syncedAt) status = `Son yenileme ${syncText(syncedAt)}`;

  const productUnit = findUnit(model, productRef);
  const matchUnit = findUnit(model, matchRef);

  // Ürün sayfası açıkken alt sekme şeridi kalkar: iOS'ta sayfanın z-index'i şeridi
  // geçemez, kaydet çubuğu arkasında kalır.
  const fullScreen = Boolean(productUnit);
  React.useLayoutEffect(() => {
    onFullScreen?.(fullScreen);
    return () => onFullScreen?.(false);
  }, [fullScreen, onFullScreen]);

  let body;
  if (query.isPending) body = <p className="stk-state">Yükleniyor…</p>;
  else if (query.isError && !data) {
    body = (
      <div className="stk-state">
        <p>{query.error?.message || 'Ürünler alınamadı.'}</p>
        <button type="button" className="stk-btn" onClick={() => query.refetch()}>Tekrar dene</button>
      </div>
    );
  } else if (model.units.length === 0) {
    body = <p className="stk-state">{refresh.isPending ? 'Mağazalar okunuyor…' : 'Mağazalarda ürün bulunamadı.'}</p>;
  } else {
    body = (
      <>
        {rows}
        {rows.length === 0 && offUnits.length === 0 && (
          <p className="stk-state">{q ? `“${q}” bulunamadı` : activeFilter ? activeFilter.empty : 'Satışta ürün yok'}</p>
        )}
        {offUnits.length > 0 && (
          <>
            <h2 className="stk-section">
              <button type="button" onClick={() => setShowOff((v) => !v)} aria-expanded={offOpen}>
                Satışta olmayanlar <span>{offUnits.length}</span>
                <StkIcon.Down className={`stk-chev${offOpen ? ' is-open' : ''}`} />
              </button>
            </h2>
            {offOpen && rowsFor(offUnits, true)}
          </>
        )}
      </>
    );
  }

  return (
    <div className="stk-page">
      <div className="stk-top">
        {search === null ? (
          <header className="stk-head">
            <button type="button" className="stk-iconbtn" onClick={onBack} aria-label="Geri"><StkIcon.Back /></button>
            <div className="stk-head-text">
              <h1>Stok ve fiyat</h1>
              <div className="stk-head-sub">
                <p role="status" className={failed.length > 0 || refresh.isError ? 'stk-warn' : undefined}>{status}</p>
                {!refresh.isPending && <button type="button" onClick={() => refresh.mutate()}>Yenile</button>}
              </div>
            </div>
            <button type="button" className="stk-searchbtn" onClick={() => setSearch('')} aria-label="Ürün ara"><StkIcon.Search size={18} />Ara</button>
          </header>
        ) : (
          <div className="stk-head is-search">
            <label className="stk-search">
              <StkIcon.Search size={18} />
              <input type="search" autoFocus value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Ad, renk, stok kodu" aria-label="Ürün ara" />
            </label>
            <button type="button" className="stk-textbtn" onClick={() => setSearch(null)}>Kapat</button>
          </div>
        )}
        <div className="stk-tabs" role="group" aria-label="Mağaza">
          {[['hepsi', 'Hepsi'], ['trendyol', 'Trendyol'], ['hepsiburada', 'Hepsiburada']].map(([id, label]) => (
            <button key={id} type="button" aria-pressed={scope === id} className={scope === id ? 'is-on' : undefined} onClick={() => setScope(id)}>
              <b>{countOf(id)}</b>
              <span>{id !== 'hepsi' && <StoreDot store={id} />}{label}</span>
            </button>
          ))}
        </div>
        <div className="stk-filters" role="group" aria-label="Süzgeç">
          {FILTERS.map((f) => {
            const n = (f.off ? scoped : selling).filter(f.test).length;
            const on = filter === f.id;
            if (f.id === 'look' && n === 0 && !on) return null;
            return (
              <button key={f.id} type="button" aria-pressed={on} className={on ? 'is-on' : undefined} onClick={() => setFilter(on ? null : f.id)}>
                {f.label} <b>{n}</b>
              </button>
            );
          })}
        </div>
        <div className="stk-cols" aria-hidden="true">
          <span>Ürün</span>
          {scope === 'hepsi'
            ? STORE_IDS.map((s) => <span key={s}><StoreDot store={s} />{STORES[s].short}</span>)
            : <><span>Fiyat</span><span>{STORES[otherStore(scope)].short} eşi</span></>}
          <span>Stok</span>
        </div>
      </div>

      <div className="stk-list">{body}</div>

      {productUnit && (
        <StockPriceProduct
          family={model.byFamily.get(productUnit.family)}
          unit={productUnit}
          editable={data.editable === true}
          busy={action.isPending || refresh.isPending}
          onSelect={(u) => setProductRef(unitRef(u))}
          onBack={() => { setProductRef(null); setToast(null); }}
          onMatch={openMatch}
          onUnlink={unlink}
          onSave={save}
          onDismiss={dismiss}
          onRefresh={() => refresh.mutate()}
          onOpenSettings={onOpenSettings}
        />
      )}

      <MatchSheet
        model={model}
        unit={matchUnit}
        busy={action.isPending}
        error={matchUnit && action.isError ? action.error?.message || 'Olmadı, tekrar dene.' : null}
        onClose={() => setMatchRef(null)}
        onLink={link}
        onSingle={markSingle}
      />

      {toast && (
        <div className={`stk-toast${productUnit ? ' is-low' : ''}`} role="status">
          <span>{toast.text}</span>
          {toast.undo && <button type="button" onClick={toast.undo} disabled={action.isPending}>Geri al</button>}
        </div>
      )}
    </div>
  );
}
