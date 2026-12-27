import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { MobileStockPrices } from '../mobile/stockPrices/MobileStockPrices';
import { MobileMenu } from '../mobile/MobileMenu';
import { buildModel, candidatesFor, findUnit, isLow, matchesQuery, money, similarity, suggestionFor } from '../mobile/stockPrices/stockPriceModel';
import { fieldProblem, firstProblem, isUnitChanged, parsePrice, previewStores, priceText, samePrices, toItems, toggleAll, writeField } from '../mobile/stockPrices/stockPriceDraft';
import { canSeePage } from '../permissions';
import { queryKeysForWrite } from '../hooks/writeInvalidation';
import * as api from '../api';

vi.mock('../api', () => ({
  getMarketplaceProducts: vi.fn(),
  refreshMarketplaceProducts: vi.fn(),
  linkMarketplaceListings: vi.fn(),
  unlinkMarketplaceListings: vi.fn(),
  setMarketplaceSingle: vi.fn(),
  sendMarketplaceChanges: vi.fn(),
  dismissMarketplaceUpdate: vi.fn(),
}));

const L = (channel, id, o = {}) => ({
  channel, id, group: id, title: null, variant: null, variantType: null, stockCode: id, barcode: null,
  stock: 1, price: 100, closed: false, locked: false, lockReason: null, imageUrl: null, url: null, ...o,
});
const ty = (id, o) => L('trendyol', id, { barcode: id, ...o });
const hb = (id, o) => L('hepsiburada', id, o);
const lotusT = (id, variant, o) => ty(id, { group: 'LOTUS', title: 'Lotus Buhurdanlık', variant, variantType: 'renk', price: 349, ...o });
const lotusH = (id, variant, o) => hb(id, { group: 'OKY-BUH', title: 'Lotus Buhurdanlık | Seramik', variant, variantType: 'renk', price: 389, ...o });

function sample(over = {}) {
  const now = new Date().toISOString();
  return {
    stores: { trendyol: { configured: true, syncedAt: now }, hepsiburada: { configured: true, syncedAt: now } },
    listings: [
      lotusT('T-SIY', 'Siyah', { stock: 9, stockCode: 'BUH-SIY', url: 'https://www.trendyol.com/x-p-1' }),
      lotusT('T-SAR', 'Sarı', { stock: 6 }),
      lotusT('T-MAV', 'Mavi', { stock: 0 }),
      ty('T-GOZ', { title: 'Lavanta Göz Yastığı', stock: 20, price: 449.99 }),
      ty('T-CADI', { title: 'Cadı Figürlü Tütsülük', stock: 3 }),
      lotusH('H-SIY', 'Siyah', { stock: 9 }),
      lotusH('H-SAR', 'Sarı', { stock: 4 }),
      lotusH('H-TUR', 'Turuncu', { stock: 5, closed: true }),
      hb('H-LGM', { title: 'Lavanta Göz Minderi', stock: 18, price: 449.99 }),
      hb('H-YLANG', { stockCode: 'HEM-IS-YLANG', stock: 3, price: 139 }),
    ],
    links: [
      { id: '1', trendyolId: 'T-SIY', hepsiburadaId: 'H-SIY' },
      { id: '2', trendyolId: 'T-SAR', hepsiburadaId: 'H-SAR' },
    ],
    singles: [{ channel: 'trendyol', id: 'T-CADI' }],
    editable: false,
    updates: [],
    ...over,
  };
}

let current;
function open(data = sample(), props = {}) {
  current = data;
  api.getMarketplaceProducts.mockImplementation(async () => current);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={client}><MobileStockPrices onBack={props.onBack || (() => {})} onOpenSettings={props.onOpenSettings} onFullScreen={props.onFullScreen} /></QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  api.refreshMarketplaceProducts.mockResolvedValue({ failed: [] });
});

describe('stok ve fiyat hesapları', () => {
  it('eşleşen iki ilan tek satır olur, HB grubunun kalanı aynı ürünün altına gelir', () => {
    const m = buildModel(sample());
    expect(m.units).toHaveLength(8);
    const black = findUnit(m, { channel: 'hepsiburada', id: 'H-SIY' });
    expect(black.key).toBe('trendyol:T-SIY');
    expect(black.stock).toBe(9);
    const orange = findUnit(m, { channel: 'hepsiburada', id: 'H-TUR' });
    expect(orange.family).toBe(black.family);
    expect(orange.selling).toBe(false); // stoğu var ama mağazada kapalı
    expect(m.byFamily.get(black.family).units).toHaveLength(4);
  });

  it('hiç eşleşme yokken iki mağazanın grubu ayrı ürünlerdir', () => {
    const m = buildModel(sample({ links: [] }));
    expect(findUnit(m, { channel: 'trendyol', id: 'T-SIY' }).family).not.toBe(findUnit(m, { channel: 'hepsiburada', id: 'H-SIY' }).family);
  });

  it('adetler farklıysa işaretler ve düşük olanı sayar', () => {
    const u = findUnit(buildModel(sample()), { channel: 'trendyol', id: 'T-SAR' });
    expect(u.differs).toBe(true);
    expect(u.stock).toBe(4);
    expect(isLow(u)).toBe(true);
  });

  it('eşi mağazadan kalkmış bağ satırı bozmaz', () => {
    const data = sample();
    data.listings = data.listings.filter((l) => l.id !== 'H-SIY');
    const u = findUnit(buildModel(data), { channel: 'trendyol', id: 'T-SIY' });
    expect(u.status).toBe('open');
    expect(u.hepsiburada).toBeNull();
  });

  it('öneri: aynı barkod ya da aynı ad ve renk; başka ürünün aynı rengi önerilmez', () => {
    expect(similarity(ty('OkaliptusYoga1-A'), hb('x', { barcode: 'okaliptusyoga1-a' })).score).toBe(100);
    expect(similarity(ty('a', { stockCode: 'BUH-SİY-01' }), hb('b', { stockCode: 'BUH-SIY-01' })).score).toBe(95);
    const m = buildModel(sample({ links: [] }));
    expect(suggestionFor(m, findUnit(m, { channel: 'trendyol', id: 'T-SAR' })).unit.key).toBe('hepsiburada:H-SAR');
    const minder = hb('H-MM', { group: 'MM', title: 'Çakra Meditasyon Minderi', variant: 'Mavi', variantType: 'renk' });
    const m2 = buildModel(sample({ links: [], listings: [lotusT('T-MAV', 'Mavi'), minder] }));
    expect(suggestionFor(m2, findUnit(m2, { channel: 'trendyol', id: 'T-MAV' }))).toBeNull();
    expect(candidatesFor(m2, findUnit(m2, { channel: 'trendyol', id: 'T-MAV' }))).toHaveLength(1);
  });

  it('eşit iki aday varsa öneri yapmaz', () => {
    const m = buildModel(sample({ links: [], listings: [ty('A', { title: 'Lotus Tütsülük' }), hb('B', { title: 'Lotus Tütsülük' }), hb('C', { title: 'Lotus Tütsülük' })] }));
    expect(suggestionFor(m, findUnit(m, { channel: 'trendyol', id: 'A' }))).toBeNull();
  });

  it('para ve arama', () => {
    expect([money(349), money(449.9), money(2199), money(null)]).toEqual(['₺349', '₺449,90', '₺2.199', '']);
    const u = findUnit(buildModel(sample()), { channel: 'trendyol', id: 'T-SIY' });
    expect(matchesQuery(u, 'LOTUS siyah')).toBe(true);
    expect(matchesQuery(u, 'h-siy')).toBe(true); // eşinin stok kodu da aranır
    expect(matchesQuery(u, 'sarı')).toBe(false);
  });
});

describe('liste', () => {
  it('sayılar, süzgeçler ve satışta olmayanlar', async () => {
    open();
    await screen.findByText('Lotus Buhurdanlık');
    expect(screen.getByRole('button', { name: /^6\s*Hepsi$/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Sorunlu 1/ })).toBeInTheDocument();
    expect(screen.getByText('1 renkte adet farklı')).toBeInTheDocument();
    expect(screen.getByText('Yalnız Trendyol’da')).toBeInTheDocument();
    expect(screen.getByText('HEM-IS-YLANG')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Eşleşmeyen/ }));
    expect(screen.queryByText('Cadı Figürlü Tütsülük')).toBeNull();
    expect(screen.getByText('Lavanta Göz Yastığı')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Eşleşmeyen/ }));

    expect(screen.queryByText('Mavi')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Satışta olmayanlar 2/ }));
    fireEvent.click(screen.getAllByRole('button', { name: /Lotus Buhurdanlık, seçenekleri göster/ })[1]);
    expect(screen.getByText('Mavi')).toBeInTheDocument();
    expect(screen.getByText('Satışa kapalı')).toBeInTheDocument(); // Turuncu: HB'de kapalı
  });

  it('Eşleşen süzgeci bütün eşleri, satışta olmayanlarla birlikte ve neyle eşleştiğini yazarak gösterir', async () => {
    const data = sample();
    data.listings.push(hb('H-MAV', { group: 'OKY-BUH', title: 'Buhurdanlık mavi HB', stock: 0 }));
    data.links.push({ id: '3', trendyolId: 'T-MAV', hepsiburadaId: 'H-MAV' });
    open(data);
    fireEvent.click(await screen.findByRole('button', { name: 'Eşleşen 3' }));
    expect(screen.queryByText('Lavanta Göz Yastığı')).toBeNull();
    expect(screen.getByText('Lotus Buhurdanlık | Seramik, siyah')).toBeInTheDocument();
    expect(screen.getByText('Lotus Buhurdanlık, mavi')).toBeInTheDocument(); // stoğu yok, yine görünür
    expect(screen.getByText('Buhurdanlık mavi HB')).toBeInTheDocument();
    expect(screen.queryByText('Turuncu')).toBeNull();
  });

  it('hiç eşleşme yokken Eşleşen süzgeci bunu söyler', async () => {
    open(sample({ links: [] }));
    fireEvent.click(await screen.findByRole('button', { name: 'Eşleşen 0' }));
    expect(screen.getByText('Henüz eşleşen ürün yok')).toBeInTheDocument();
  });

  it('Hepsiburada ilanı kendi fotoğrafını gösterir, eşleşince Trendyol fotoğrafı öndedir', () => {
    const photo = 'https://productimages.hepsiburada.net/s/777/500/1.jpg';
    const m = buildModel(sample({ listings: [ty('A', { imageUrl: 'https://cdn.dsmcdn.com/a.jpg' }), hb('B', { imageUrl: photo }), hb('C', { imageUrl: photo })], links: [{ id: '1', trendyolId: 'A', hepsiburadaId: 'B' }], singles: [] }));
    expect(findUnit(m, { channel: 'hepsiburada', id: 'C' }).imageUrl).toBe(photo);
    expect(findUnit(m, { channel: 'trendyol', id: 'A' }).imageUrl).toBe('https://cdn.dsmcdn.com/a.jpg');
  });

  it('Yenile düğmesi mağazaları yeniden okur', async () => {
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Yenile' }));
    await waitFor(() => expect(api.refreshMarketplaceProducts).toHaveBeenCalledTimes(1));
  });

  it('seçenekler açılınca farklı adetler iki mağaza için ayrı yazar', async () => {
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Lotus Buhurdanlık, seçenekleri göster' }));
    const row = screen.getByText('Sarı').closest('.stk-row');
    expect(within(row).getByText('Adetler farklı')).toBeInTheDocument();
    expect(row.querySelector('.stk-stock').textContent).toBe('64');
  });

  it('liste yeniyse mağazalara gitmez; eskiyse açılışta bir kez okur ve düşen mağazayı yazar', async () => {
    const { unmount } = open();
    await screen.findByText('Lotus Buhurdanlık');
    expect(api.refreshMarketplaceProducts).not.toHaveBeenCalled();
    expect(screen.getByText(/^Son yenileme/)).toBeInTheDocument();
    unmount();

    api.refreshMarketplaceProducts.mockResolvedValue({ failed: ['hepsiburada'] });
    const old = new Date(Date.now() - 20 * 60 * 1000).toISOString();
    open(sample({ stores: { trendyol: { configured: true, syncedAt: old }, hepsiburada: { configured: true, syncedAt: old } } }));
    expect(await screen.findByText('Hepsiburada okunamadı')).toBeInTheDocument();
    expect(api.refreshMarketplaceProducts).toHaveBeenCalledTimes(1);
  });

  it('veri alınamazsa hatayı ve yeniden dene düğmesini gösterir', async () => {
    api.getMarketplaceProducts.mockRejectedValueOnce(new Error('Sunucuya ulaşılamadı.'));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    current = sample();
    render(<QueryClientProvider client={client}><MobileStockPrices onBack={() => {}} /></QueryClientProvider>);
    expect(await screen.findByText('Sunucuya ulaşılamadı.')).toBeInTheDocument();
    api.getMarketplaceProducts.mockImplementation(async () => current);
    fireEvent.click(screen.getByRole('button', { name: 'Tekrar dene' }));
    expect(await screen.findByText('Lotus Buhurdanlık')).toBeInTheDocument();
  });
});

describe('elle eşleştirme', () => {
  it('olası eşi sorar, eşleştirir ve geri alınabilir', async () => {
    api.linkMarketplaceListings.mockImplementation(async (ids) => {
      const link = { id: '9', ...ids };
      current = { ...current, links: [...current.links, link] };
      return link;
    });
    api.unlinkMarketplaceListings.mockImplementation(async (id) => {
      current = { ...current, links: current.links.filter((l) => l.id !== id) };
      return { id };
    });
    open(sample({ links: [] }));
    fireEvent.click(await screen.findByRole('button', { name: 'Lavanta Göz Yastığı, Hepsiburada’da eşini seç' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Aynı ürün mü?')).toBeInTheDocument();
    expect(within(dialog).getByText('Lavanta Göz Minderi')).toBeInTheDocument();
    expect(within(dialog).getByText(/stoğu ve fiyatı değiştirmez/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Eşle' }));
    await waitFor(() => expect(api.linkMarketplaceListings).toHaveBeenCalledWith({ trendyolId: 'T-GOZ', hepsiburadaId: 'H-LGM' }));
    expect(await screen.findByText('Eşleşti')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Geri al'));
    await waitFor(() => expect(api.unlinkMarketplaceListings).toHaveBeenCalledWith('9'));
  });

  it('aday belirsizse liste açılır; aranır, seçilir, yine de önce sorulur', async () => {
    api.linkMarketplaceListings.mockResolvedValue({ id: '9', trendyolId: 'T-CADI', hepsiburadaId: 'H-YLANG' });
    open(sample({ singles: [] }));
    fireEvent.click(await screen.findByRole('button', { name: 'Cadı Figürlü Tütsülük, Hepsiburada’da eşini seç' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Eşini seç')).toBeInTheDocument();
    // Seçilen ürün listenin üstünde durur, aday seçilince de yerinde kalır.
    const chosen = () => within(dialog).getByText('Trendyol, seçtiğin ürün').closest('.stk-pair-card');
    expect(chosen()).toHaveTextContent('Cadı Figürlü Tütsülük');
    fireEvent.change(within(dialog).getByLabelText('Eşini ara'), { target: { value: 'ylang' } });
    const cands = dialog.querySelectorAll('.stk-cand');
    expect(cands).toHaveLength(1);
    fireEvent.click(cands[0]);
    expect(chosen()).toHaveTextContent('Cadı Figürlü Tütsülük');
    expect(api.linkMarketplaceListings).not.toHaveBeenCalled();
    expect(within(dialog).getByText('Aynı ürün mü?')).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Eşle' }));
    await waitFor(() => expect(api.linkMarketplaceListings).toHaveBeenCalledWith({ trendyolId: 'T-CADI', hepsiburadaId: 'H-YLANG' }));
  });

  it('pencere başka bir ilan için açılınca önceki seçim kalmaz', async () => {
    open(sample({ links: [], singles: [] }));
    fireEvent.click(await screen.findByRole('button', { name: 'Cadı Figürlü Tütsülük, Hepsiburada’da eşini seç' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Eşini seç')).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Kapat' }));
    fireEvent.click(screen.getByLabelText('Lavanta Göz Yastığı, Hepsiburada’da eşini seç'));
    expect(await screen.findByText('Aynı ürün mü?')).toBeInTheDocument();
  });

  it('çakışma hatası pencerede yazar, pencere açık kalır', async () => {
    api.linkMarketplaceListings.mockRejectedValue(new Error('Bu ilan zaten başka bir ilanla eşleşmiş.'));
    open(sample({ links: [] }));
    fireEvent.click(await screen.findByRole('button', { name: 'Lavanta Göz Yastığı, Hepsiburada’da eşini seç' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Eşle' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('zaten başka bir ilanla');
  });

  it('“Yalnız Trendyol’da satıyorum” işaretler', async () => {
    api.setMarketplaceSingle.mockImplementation(async (s) => s);
    open(sample({ links: [] }));
    fireEvent.click(await screen.findByRole('button', { name: 'Lavanta Göz Yastığı, Hepsiburada’da eşini seç' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Yalnız Trendyol’da satıyorum' }));
    await waitFor(() => expect(api.setMarketplaceSingle).toHaveBeenCalledWith({ channel: 'trendyol', id: 'T-GOZ', single: true }));
    expect(await screen.findByText('Yalnız Trendyol’da satılıyor')).toBeInTheDocument();
  });
});

describe('ürün sayfası', () => {
  it('seçenekler arasında gezilir, fiyatlar ve farklı adet görünür, listeye dönülür', async () => {
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Lotus Buhurdanlık, ürün sayfası' }));
    const page = screen.getByRole('region', { name: 'Lotus Buhurdanlık' });
    expect(within(page).getByText('İki mağazada da aynı')).toBeInTheDocument();
    expect(within(page).getByText('₺349')).toBeInTheDocument();
    expect(within(page).getByText('₺389')).toBeInTheDocument();
    expect(within(page).getByRole('link', { name: 'Trendyol’da ilanı gör' })).toHaveAttribute('href', 'https://www.trendyol.com/x-p-1');
    fireEvent.click(within(page).getByRole('button', { name: /Sarı/ }));
    expect(within(page).getByText('İki mağazada farklı')).toBeInTheDocument();
    fireEvent.click(within(page).getByRole('button', { name: /Turuncu/ }));
    expect(within(page).getByText('Satışa kapalı')).toBeInTheDocument();
    expect(within(page).getByRole('button', { name: 'Eşini seç' })).toBeInTheDocument();
    fireEvent.click(within(page).getByRole('button', { name: 'Geri' }));
    expect(screen.queryByRole('region', { name: 'Lotus Buhurdanlık' })).toBeNull();
  });

  it('açıkken alt şeridi kaldırtır, listeye dönünce ve ekrandan çıkınca geri getirir', async () => {
    const onFullScreen = vi.fn();
    const { unmount } = open(sample(), { onFullScreen });
    fireEvent.click(await screen.findByRole('button', { name: 'Lotus Buhurdanlık, ürün sayfası' }));
    expect(onFullScreen).toHaveBeenLastCalledWith(true);
    fireEvent.click(within(screen.getByRole('region', { name: 'Lotus Buhurdanlık' })).getByRole('button', { name: 'Geri' }));
    expect(onFullScreen).toHaveBeenLastCalledWith(false);
    fireEvent.click(screen.getByRole('button', { name: 'Lotus Buhurdanlık, ürün sayfası' }));
    unmount();
    expect(onFullScreen).toHaveBeenLastCalledWith(false);
  });

  it('eşleşme kaldırılınca sayfa aynı üründe kalır', async () => {
    api.unlinkMarketplaceListings.mockImplementation(async (id) => {
      current = { ...current, links: current.links.filter((l) => l.id !== id) };
      return { id };
    });
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Lotus Buhurdanlık, ürün sayfası' }));
    fireEvent.click(screen.getByRole('button', { name: 'Bu rengin eşleşmesini kaldır' }));
    await waitFor(() => expect(api.unlinkMarketplaceListings).toHaveBeenCalledWith('1'));
    expect(await screen.findByText('Eşleşme kaldırıldı')).toBeInTheDocument();
    const page = screen.getByRole('region', { name: 'Lotus Buhurdanlık' });
    expect(within(page).getByRole('button', { name: 'Eşini seç' })).toBeInTheDocument();
  });
});

const upd = (channel, listingId, kind, status, o = {}) => ({
  id: `${channel}-${listingId}-${kind}`, channel, listingId, kind, from: 1, to: 14, status, reason: null,
  requestedAt: new Date().toISOString(), settledAt: status === 'pending' ? null : new Date().toISOString(), ...o,
});

describe('düzenleme kuralları', () => {
  const model = (over) => buildModel(sample(over));
  const unitOf = (m, id) => findUnit(m, { channel: id.startsWith('T') ? 'trendyol' : 'hepsiburada', id });

  it('fiyat metnini okur ve yazar', () => {
    expect(['449,90', '449.90', '2.199', '2.199,5', '349', '', ',', '1.2.3'].map(parsePrice)).toEqual([449.9, 449.9, 2199, 2199.5, 349, null, null, 123]);
    expect([priceText(449.9), priceText(2199), priceText(null)]).toEqual(['449,90', '2199', '']);
  });

  it('istek yalnız değişeni taşır; seen mağazadaki değerdir', () => {
    const m = model();
    const black = unitOf(m, 'T-SIY');
    const draft = { [black.key]: { stock: '14', trendyol: '329,90', hepsiburada: '389' } };
    expect(toItems([black], draft)).toEqual([{
      trendyolId: 'T-SIY', hepsiburadaId: 'H-SIY', stock: 14, prices: { trendyol: 329.9 },
      seen: { trendyol: { stock: 9, price: 349 }, hepsiburada: { stock: 9, price: 389 } },
    }]);
    expect(toItems([black], { [black.key]: { stock: '9' } })).toEqual([]);
    const fresh = [{ channel: 'trendyol', listingId: 'T-SIY', kind: 'stock', seen: 9, now: 8 }];
    expect(toItems([black], draft, fresh)[0].seen.trendyol.stock).toBe(8);
  });

  it('adetler farklıyken mevcut sayıyı seçmek de değişikliktir', () => {
    const yellow = unitOf(model(), 'T-SAR');
    expect(isUnitChanged(yellow, { [yellow.key]: { stock: '4' } })).toBe(true);
    expect(isUnitChanged(yellow, {})).toBe(false);
  });

  it('sorunları yakalar: boş, sıfır fiyat, %70, mağazanın kapattığı yön, süren gönderim', () => {
    const m = model({ updates: [upd('trendyol', 'T-SAR', 'stock', 'pending')] });
    const black = unitOf(m, 'T-SIY');
    const at = (field, text) => fieldProblem(black, { [black.key]: { [field]: text } }, field);
    expect(at('stock', '')).toBe('Adet yaz');
    expect(at('trendyol', '0')).toBe('Fiyat yaz');
    expect(at('trendyol', '100')).toMatch(/Yüzde 70/);
    expect(at('trendyol', '105')).toBeNull();
    expect(at('hepsiburada', '100')).toBeNull(); // %70 kuralı yalnız Trendyol'un
    const limited = { ...black, hepsiburada: { ...black.hepsiburada, noPriceIncrease: true, noStockDecrease: true } };
    expect(fieldProblem(limited, { [black.key]: { hepsiburada: '390' } }, 'hepsiburada')).toMatch(/artırmaya/);
    expect(fieldProblem(limited, { [black.key]: { stock: '5' } }, 'stock')).toMatch(/azaltmaya/);
    const yellow = unitOf(m, 'T-SAR');
    expect(firstProblem([black, yellow], { [yellow.key]: { stock: '20' } })).toMatchObject({ unit: yellow, text: expect.stringMatching(/Önceki değişiklik/) });
  });

  it('"hepsine uygula"yı hesaplar', () => {
    const m = model();
    const units = m.byFamily.get('t:LOTUS').units;
    const black = unitOf(m, 'T-SIY');
    expect(samePrices(units)).toBe(true);
    const all = writeField({}, units, black, 'trendyol', '200', true);
    expect(units.filter((u) => isUnitChanged(u, all)).map((u) => u.variant).sort()).toEqual(['Mavi', 'Sarı', 'Siyah']);
    const one = toggleAll(all, units, black, false);
    expect(units.filter((u) => isUnitChanged(u, one)).map((u) => u.variant)).toEqual(['Siyah']);
    expect(units.filter((u) => isUnitChanged(u, toggleAll(one, units, black, true)))).toHaveLength(3);
  });

  it('önizleme: aynı değişiklik tek satır, zaten aynı olan mağaza boş, büyük fark işaretli', () => {
    const m = model();
    const units = m.byFamily.get('t:LOTUS').units;
    const yellow = unitOf(m, 'T-SAR');
    const all = writeField({}, units, unitOf(m, 'T-SIY'), 'trendyol', '200', true);
    const draft = writeField(all, units, yellow, 'stock', '6', false);
    const [t, h] = previewStores(units, draft);
    expect(t).toMatchObject({ store: 'trendyol', changes: [{ kind: 'price', from: 349, to: 200, big: true }] }); // stok zaten 6
    expect(t.changes[0].names).toHaveLength(3);
    expect(h).toMatchObject({ store: 'hepsiburada', changes: [{ kind: 'stock', from: 4, to: 6, names: ['Sarı'], big: false }] });
    const fresh = [{ channel: 'hepsiburada', listingId: 'H-SAR', kind: 'stock', seen: 4, now: 3 }];
    expect(previewStores(units, draft, fresh)[1].changes[0].from).toBe(3);
  });
});

describe('stok ve fiyat gönderme', () => {
  const editable = (over = {}) => sample({ editable: true, ...over });
  async function openBlack(data = editable(), props) {
    open(data, props);
    fireEvent.click(await screen.findByRole('button', { name: 'Lotus Buhurdanlık, ürün sayfası' }));
    return screen.getByRole('region', { name: 'Lotus Buhurdanlık' });
  }
  // Önizlemeyi açar ve pencereyi döner; göndermek için içindeki "Gönder"e basılır.
  async function preview(page) {
    // Metinle aranır: jsdom'da kapanan pencere sayfayı bir süre aria-hidden bırakır.
    fireEvent.click(within(page).getByText('Önizle ve gönder'));
    return screen.findByRole('dialog');
  }
  const send = (dialog, name = 'Gönder') => fireEvent.click(within(dialog).getByRole('button', { name }));
  const type = (page, label, value) => fireEvent.change(within(page).getByLabelText(label), { target: { value } });

  it('ayar kapalıyken kutu ve kaydet düğmesi yoktur, nedeni ve ayarların yolu yazar', async () => {
    const onOpenSettings = vi.fn();
    const page = await openBlack(sample(), { onOpenSettings });
    expect(within(page).getByText('Stok ve fiyat düzenleme kapalı')).toBeInTheDocument();
    fireEvent.click(within(page).getByRole('button', { name: 'Ayarları aç' }));
    expect(onOpenSettings).toHaveBeenCalled();
    expect(within(page).queryByLabelText('Stok')).toBeNull();
    expect(within(page).queryByLabelText('Trendyol fiyatı')).toBeNull();
    expect(within(page).queryByRole('button', { name: 'Önizle ve gönder' })).toBeNull();
  });

  it('stok değişince kaydeder, iki mağazanın altında ayrı ayrı "gönderiliyor" yazar', async () => {
    api.sendMarketplaceChanges.mockImplementation(async () => {
      const updates = [upd('trendyol', 'T-SIY', 'stock', 'pending', { from: 9 }), upd('hepsiburada', 'H-SIY', 'stock', 'pending', { from: 9 })];
      current = { ...current, updates };
      return { status: 'sent', updates };
    });
    const page = await openBlack();
    expect(within(page).queryByText('Stok ve fiyat düzenleme kapalı')).toBeNull();
    type(page, 'Stok', '14');
    expect(within(page).getByText('Önceki stok 9')).toBeInTheDocument();
    expect(within(page).getByText('İki mağazaya da gönderilecek.')).toBeInTheDocument();
    const dialog = await preview(page);
    expect(api.sendMarketplaceChanges).not.toHaveBeenCalled(); // önizleme hiçbir şey göndermez
    for (const store of ['Trendyol', 'Hepsiburada']) {
      const part = within(dialog).getByRole('region', { name: store });
      expect(within(part).getByLabelText('Önceki 9')).toBeInTheDocument();
      expect(within(part).getByLabelText('Yeni 14')).toBeInTheDocument();
      expect(within(part).getByText('Siyah')).toBeInTheDocument();
    }
    send(dialog);
    await waitFor(() => expect(api.sendMarketplaceChanges).toHaveBeenCalledWith([expect.objectContaining({ trendyolId: 'T-SIY', hepsiburadaId: 'H-SIY', stock: 14 })]));
    expect(await within(page).findAllByText('Stok gönderiliyor…')).toHaveLength(2);
    expect(within(page).getByLabelText('Stok')).toHaveValue('14');
    expect(within(page).getByText('Gönderiliyor. Beklemeden çıkabilirsin.')).toBeInTheDocument();
    expect(within(page).getByText('Listeye dön')).toBeInTheDocument();
  });

  it('gönder düğmesi baştan beri görünür, değişiklik olunca açılır, Vazgeç geri kapatır', async () => {
    const page = await openBlack();
    expect(within(page).getByRole('button', { name: 'Önizle ve gönder' })).toBeDisabled();
    fireEvent.click(within(page).getByRole('button', { name: 'Artır' }));
    expect(within(page).getByRole('button', { name: 'Önizle ve gönder' })).toBeEnabled();
    fireEvent.click(within(page).getByRole('button', { name: 'Vazgeç' }));
    expect(within(page).getByRole('button', { name: 'Önizle ve gönder' })).toBeDisabled();
    expect(within(page).getByLabelText('Stok')).toHaveValue('9');
  });

  it('adetler farklıysa hazır sayı göstermez, hangisinin doğru olduğunu sorar', async () => {
    const page = await openBlack();
    fireEvent.click(within(page).getByRole('button', { name: /Sarı/ }));
    expect(within(page).getByText('İki mağazada farklı. Doğrusunu seç ya da yaz.')).toBeInTheDocument();
    expect(within(page).getByLabelText('Stok')).toHaveValue('');
    const choice = within(page).getByRole('group', { name: 'Hangi adet doğru' });
    fireEvent.click(within(choice).getByRole('button', { name: /Trendyol/ }));
    expect(within(page).getByLabelText('Stok')).toHaveValue('6');
    expect(within(page).getByText('İki mağazada da 6 olacak')).toBeInTheDocument();
    expect(within(page).getByText('Hepsiburada’ya gönderilecek.')).toBeInTheDocument(); // Trendyol zaten 6
    expect(within(page).getByRole('button', { name: 'Önizle ve gönder' })).toBeEnabled();
  });

  it('sonucu kaydet çubuğunda yazar: güncellendi ya da hangi mağazada olmadığı', async () => {
    const sent = [upd('trendyol', 'T-SIY', 'stock', 'pending', { from: 9 }), upd('hepsiburada', 'H-SIY', 'stock', 'pending', { from: 9 })];
    api.sendMarketplaceChanges.mockImplementation(async () => {
      current = { ...current, updates: [{ ...sent[0], status: 'rejected', reason: 'x', settledAt: sent[0].requestedAt }, { ...sent[1], status: 'applied', settledAt: sent[1].requestedAt }] };
      return { status: 'sent', updates: sent };
    });
    const page = await openBlack();
    type(page, 'Stok', '14');
    send(await preview(page));
    expect(await within(page).findByText('Trendyol’da olmadı. Nedeni yukarıda yazıyor.')).toBeInTheDocument();
    type(page, 'Stok', '15'); // yeni düzenleme eski sonucu kaldırır
    expect(within(page).queryByText(/olmadı/)).toBeNull();
  });

  it('%30 ve üstü fiyat değişikliğini önizlemede uyarır; geri dönünce yazılan durur', async () => {
    api.sendMarketplaceChanges.mockResolvedValue({ status: 'sent', updates: [] });
    const page = await openBlack();
    fireEvent.click(within(page).getByRole('checkbox'));
    type(page, 'Trendyol fiyatı', '199');
    const dialog = await preview(page);
    expect(within(dialog).getByText('Yüzde 43 düşüyor, doğru mu?')).toBeInTheDocument();
    expect(within(within(dialog).getByRole('region', { name: 'Hepsiburada' })).getByText('Değişiklik yok')).toBeInTheDocument();
    send(dialog, 'Düzenlemeye dön');
    expect(api.sendMarketplaceChanges).not.toHaveBeenCalled();
    expect(within(page).getByLabelText('Trendyol fiyatı')).toHaveValue('199');
    send(await preview(page));
    await waitFor(() => expect(api.sendMarketplaceChanges).toHaveBeenCalledWith([expect.objectContaining({ prices: { trendyol: 199 } })]));
  });

  it('fiyat bütün renklere uygulanır, önizleme hangi renkler olduğunu söyler', async () => {
    const page = await openBlack();
    type(page, 'Trendyol fiyatı', '339');
    expect(within(page).getByText('3 renkte değişiklik var. Trendyol’a gönderilecek.')).toBeInTheDocument();
    expect(within(await preview(page)).getByText('Siyah, Sarı, Mavi')).toBeInTheDocument(); // Turuncu Trendyol'da yok
  });

  it('bu arada satış olduysa göndermeden sorar, güncel değerle yeniden gönderir', async () => {
    api.sendMarketplaceChanges
      .mockResolvedValueOnce({ status: 'changed', changed: [{ channel: 'trendyol', listingId: 'T-SIY', kind: 'stock', seen: 9, now: 8 }] })
      .mockResolvedValueOnce({ status: 'sent', updates: [] });
    const page = await openBlack();
    type(page, 'Stok', '14');
    const dialog = await preview(page);
    send(dialog);
    expect(await within(dialog).findByText('Bu arada mağazada değişmiş')).toBeInTheDocument();
    expect(within(dialog).getByText('Siyah: Trendyol’da stok 9 değil, 8.')).toBeInTheDocument();
    expect(within(dialog).getByLabelText('Önceki 8')).toBeInTheDocument();
    send(dialog, 'Yine de gönder');
    await waitFor(() => expect(api.sendMarketplaceChanges).toHaveBeenCalledTimes(2));
    expect(api.sendMarketplaceChanges.mock.calls[1][0][0]).toMatchObject({ stock: 14, seen: { trendyol: { stock: 8 } } });
  });

  it('gönderilemezse yazılanlar kalır ve hata görünür', async () => {
    api.sendMarketplaceChanges.mockRejectedValue(new Error('Trendyol okunamadı. Hiçbir şey gönderilmedi.'));
    const page = await openBlack();
    type(page, 'Stok', '14');
    const dialog = await preview(page);
    send(dialog);
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Hiçbir şey gönderilmedi');
    expect(within(page).getByLabelText('Stok')).toHaveValue('14');
  });

  it('geçersiz değerde kaydet kapalıdır', async () => {
    const page = await openBlack();
    type(page, 'Stok', '');
    expect(within(page).getByText('Adet yaz')).toBeInTheDocument();
    expect(within(page).getByRole('button', { name: 'Önizle ve gönder' })).toBeDisabled();
  });

  it('kaydetmeden çıkarken sorar', async () => {
    const page = await openBlack();
    type(page, 'Stok', '14');
    fireEvent.click(within(page).getByRole('button', { name: 'Geri' }));
    expect(within(page).getByText('Değişiklikleri göndermedin')).toBeInTheDocument();
    fireEvent.click(within(page).getByRole('button', { name: 'Göndermeden devam et' }));
    expect(screen.queryByRole('region', { name: 'Lotus Buhurdanlık' })).toBeNull();
  });

  it('mağaza başına sonuç: biri güncellendi, öteki nedeniyle reddetti; yeniden gönderilir ya da kapatılır', async () => {
    const updates = [
      upd('trendyol', 'T-SIY', 'price', 'rejected', { to: 399, reason: 'Kampanya süresince artırılamaz' }),
      upd('hepsiburada', 'H-SIY', 'stock', 'applied'),
      upd('hepsiburada', 'H-SIY', 'price', 'applied'),
    ];
    api.sendMarketplaceChanges.mockResolvedValue({ status: 'sent', updates: [] });
    api.dismissMarketplaceUpdate.mockResolvedValue({ id: 'x' });
    const page = await openBlack(editable({ updates }));
    expect(within(page).getByText('Fiyat kabul edilmedi (₺399): “Kampanya süresince artırılamaz”')).toBeInTheDocument();
    expect(within(page).getByText(/^Stok ve fiyat güncellendi, \d\d\.\d\d$/)).toBeInTheDocument();
    fireEvent.click(within(page).getByRole('button', { name: 'Yeniden gönder' }));
    send(await screen.findByRole('dialog'));
    await waitFor(() => expect(api.sendMarketplaceChanges).toHaveBeenCalledWith([expect.objectContaining({ prices: { trendyol: 399 } })]));
    fireEvent.click(await within(page).findByText('Eskisi kalsın'));
    await waitFor(() => expect(api.dismissMarketplaceUpdate).toHaveBeenCalledWith('trendyol-T-SIY-price'));
  });

  it('listede süren ve sorunlu gönderimler görünür', async () => {
    open(editable({ updates: [
      upd('trendyol', 'T-GOZ', 'price', 'pending', { to: 429 }),
      upd('hepsiburada', 'H-LGM', 'stock', 'rejected', { reason: 'x' }),
      upd('trendyol', 'T-CADI', 'stock', 'unconfirmed'),
    ] }));
    await screen.findByText('Lotus Buhurdanlık');
    const row = (name) => screen.getByText(name).closest('.stk-row');
    expect(row('Lavanta Göz Yastığı')).toHaveTextContent('Gönderiliyor…');
    expect(row('Lavanta Göz Yastığı')).toHaveTextContent('₺429');
    expect(row('Lavanta Göz Minderi')).toHaveTextContent('Hepsiburada kabul etmedi');
    expect(row('Cadı Figürlü Tütsülük')).toHaveTextContent('Trendyol’da yansımadı');
    expect(screen.getByRole('button', { name: /Sorunlu 3/ })).toBeInTheDocument();
  });
});

describe('erişim', () => {
  it('menüde yetkiliye görünür, asistana görünmez; yazma sinyali listeyi tazeler', () => {
    const { rerender } = render(<MobileMenu user={{ displayName: 'A', role: 'admin' }} onNavigate={() => {}} onLogout={() => {}} />);
    expect(screen.getByText('Stok ve fiyat')).toBeInTheDocument();
    expect(canSeePage('assistant', 'stock-prices')).toBe(false);
    expect(queryKeysForWrite('PATCH', '/settings')).toContainEqual(['marketplaceProducts']); // gönderme anahtarı
    expect(queryKeysForWrite('POST', '/marketplace-products/links')).toEqual([['marketplaceProducts']]);
    rerender(<div />);
  });
});
