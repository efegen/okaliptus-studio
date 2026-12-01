// Mobil sipariş detayı → "Kargo Etiketini Yazdır" barkod ekranı.
// iPhone ana ekran uygulamasında <a download>/data URL ekranı kilitler, gizli
// iframe'den baskı yanlış sayfayı basar; bu yüzden: Paylaş = Web Share (indirmeye
// düşmez), Yazdır = ana sayfanın baskısı + yalnız baskıda görünen kağıt.
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import * as api from '../api';
import { MobileOrderDetail } from '../mobile/MobileOrderDetail';
import { queryKeys } from '../hooks/queryKeys';

vi.mock('jsbarcode', () => ({ default: vi.fn() }));

vi.mock('../api', () => ({
  getSettings: vi.fn(async () => ({ marketplaceFulfillmentEnabled: true })),
  getTrendyolOrdersList: vi.fn(),
  getHepsiburadaOrdersList: vi.fn(async () => ({ orders: [], tabCounts: {}, total: 0, configured: false })),
  changeOrderCargoProvider: vi.fn(),
  getCargoChangeStatuses: vi.fn(),
}));

const ORDER = {
  id: 'TY1::P1', channel: 'trendyol', orderNumber: 'TY1', packageId: 'P1', status: 'Created', tab: 'yeni',
  orderDate: Date.now() - 3_600_000, agreedDeliveryDate: null, buyerName: 'Ada K.',
  cargoProvider: 'Aras Kargo Marketplace', cargoTrackingNumber: '7330000000001', cargoTrackingLink: null,
  saleAmount: 100, discount: 0, billable: 100, invoiced: false,
  lines: [{ lineId: '1', quantity: 1, productName: 'Mat', barcode: 'B1' }],
};

const DATA_URL = 'data:image/png;base64,AAAA';
const proto = HTMLCanvasElement.prototype;
const original = { toDataURL: proto.toDataURL, toBlob: proto.toBlob, print: window.print };

function openBarcode() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(queryKeys.trendyolOrders({ windowDays: 90 }), { orders: [ORDER], tabCounts: {}, total: 1 });
  render(
    <QueryClientProvider client={client}>
      <MobileOrderDetail order={ORDER} onBack={() => {}} />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole('button', { name: /Kargo Etiketini Yazdır/ }));
}

function setShare(share) {
  Object.defineProperty(navigator, 'share', { configurable: true, value: share });
  Object.defineProperty(navigator, 'canShare', { configurable: true, value: () => true });
}

beforeEach(() => {
  vi.clearAllMocks();
  api.getTrendyolOrdersList.mockResolvedValue({ orders: [ORDER], tabCounts: {}, total: 1 });
  proto.toDataURL = vi.fn(() => DATA_URL);
  proto.toBlob = vi.fn(function toBlob(cb) { cb(new Blob(['png'], { type: 'image/png' })); });
  window.print = vi.fn();
});

afterEach(() => {
  proto.toDataURL = original.toDataURL;
  proto.toBlob = original.toBlob;
  window.print = original.print;
  delete navigator.share;
  delete navigator.canShare;
  vi.restoreAllMocks();
});

describe('MobileOrderDetail — kargo barkodu', () => {
  it('Paylaş, PNG dosyasını paylaşım sayfasına verir; indirme bağlantısı açmaz', async () => {
    const share = vi.fn().mockResolvedValue(undefined);
    setShare(share);
    const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, 'click');
    openBarcode();

    const btn = await screen.findByRole('button', { name: /Paylaş/ });
    await waitFor(() => expect(btn).not.toBeDisabled());
    fireEvent.click(btn);

    expect(share).toHaveBeenCalledTimes(1);
    const [file] = share.mock.calls[0][0].files;
    expect(file).toBeInstanceOf(File);
    expect(file.name).toBe('kargo-7330000000001.png');
    expect(file.type).toBe('image/png');
    expect(anchorClick).not.toHaveBeenCalled();
  });

  it('paylaşım kapatılır ya da reddedilirse indirmeye düşmez (iPhone uygulamasını kilitler)', async () => {
    setShare(vi.fn().mockRejectedValue(Object.assign(new Error('busy'), { name: 'InvalidStateError' })));
    const createUrl = vi.fn(() => 'blob:x');
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createUrl });
    openBarcode();

    const btn = await screen.findByRole('button', { name: /Paylaş/ });
    await waitFor(() => expect(btn).not.toBeDisabled());
    fireEvent.click(btn);
    await Promise.resolve();

    expect(navigator.share).toHaveBeenCalledTimes(1);
    expect(createUrl).not.toHaveBeenCalled();
  });

  it('dosya paylaşımı olmayan tarayıcıda "PNG indir" blob dosyasını indirir', async () => {
    const createUrl = vi.fn(() => 'blob:kargo');
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createUrl });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() });
    const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function click() {
      expect(this.getAttribute('download')).toBe('kargo-7330000000001.png');
      expect(this.getAttribute('href')).toBe('blob:kargo');
    });
    openBarcode();

    const btn = await screen.findByRole('button', { name: /PNG indir/ });
    await waitFor(() => expect(btn).not.toBeDisabled());
    fireEvent.click(btn);

    expect(createUrl).toHaveBeenCalledTimes(1);
    expect(anchorClick).toHaveBeenCalledTimes(1);
  });

  it('Yazdır ana sayfayı basar; barkod yalnız baskıda görünen kağıtta, iframe yok', async () => {
    openBarcode();
    const btn = screen.getByRole('button', { name: /^Yazdır$/ });
    await waitFor(() => expect(btn).not.toBeDisabled());

    const sheet = document.body.querySelector(':scope > .od-print-sheet');
    expect(sheet).not.toBeNull();
    expect(sheet.querySelector('img').getAttribute('src')).toBe(DATA_URL);

    fireEvent.click(btn);
    expect(window.print).toHaveBeenCalledTimes(1);
    expect(document.querySelector('iframe')).toBeNull();
  });

  it('ekran kapanınca baskı kağıdı da kalkar', async () => {
    openBarcode();
    await waitFor(() => expect(document.body.querySelector('.od-print-sheet')).not.toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Kapat' }));
    expect(document.body.querySelector('.od-print-sheet')).toBeNull();
  });
});
