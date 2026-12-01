// Mobil · Pazaryeri Sipariş Detayı — sipariş listesindeki (src/mobile/MobileOrders.jsx)
// bir karta "Sipariş detayını görüntüle" denince açılan tam ekran detay.
// Tasarım kaynağı: Claude Design "Mobil Pazaryeri Sipariş Detayı" (chat26).
//
// Veri: liste ekranıyla AYNI sipariş sorgusundan (aynı query key → tek önbellek)
// canlı okunur; açılıştaki sipariş nesnesi yalnız önbellekte bulunamazsa yedektir.
// Böylece kargo firması değişikliği gibi güncellemeler detayda anında görünür.
// Bloklar: Sipariş Bilgileri, Ürünler, Kargo Bilgileri, Fatura Bilgileri; altta
// yapışkan aksiyon çubuğu. "Kargo Etiketini Yazdır" → web ekranındaki (src/orders.jsx)
// BarcodeModal'ın mobil eşi: cargoTrackingNumber'dan istemci tarafı Code128 barkod
// (Trendyol'a yazma YOK). "İşlemler → Kargo Firması Değiştir" CANLI TY yazmasıdır;
// TY değişikliği asenkron uyguladığı için süreç (onay bekleniyor → güncellendi |
// yansımadı) Kargo Bilgileri'nde gösterilir. "İşleme Al" henüz pasif. Tüm görsel
// sınıflar `od-*`.

import React from 'react';
import { createPortal } from 'react-dom';
import JsBarcode from 'jsbarcode';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getSettings } from '../api';
import { queryKeys } from '../hooks/queryKeys';
import { useCargoChangeWatcher } from '../hooks/useCargoChangeWatcher';
import { useCargoOptions } from '../hooks/useCargoOptions';
import { useMarketplaceOrders } from '../hooks/useMarketplaceOrders';
import {
  CHANNEL_LABELS,
  ORDERS_WINDOW_DAYS,
  canChangeCargo,
  cargoCode,
  channelText,
  findOrderIn,
  requestCargoChange,
  fmtClock,
  getCargoLogo,
  markCargoChangeRequested,
  recheckCargoChange,
} from '../marketplaceOrders';

// ─── Biçimlendiriciler (liste ekranıyla aynı davranış) ───────────────────────
function fmtTL(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  return `₺${n.toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function fmtDateTime(ms) {
  if (!ms) return null;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleString('tr-TR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function fmtDateLong(ms) {
  if (!ms) return null;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return null;
  const date = d.toLocaleDateString('tr-TR', { day: 'numeric', month: 'long', year: 'numeric' });
  const time = d.toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' });
  return `${date} ${time}`;
}

// Hedef zamana kalan süre "G gün HH:MM:SS" (geçmişse/yoksa null) — saniye saniye
// işleyen geri sayım, tasarımdaki gibi.
function fmtCountdown(targetMs, nowMs) {
  if (!targetMs) return null;
  const diff = targetMs - nowMs;
  if (diff <= 0) return null;
  const totalSec = Math.floor(diff / 1000);
  const gun = Math.floor(totalSec / 86400);
  const saat = Math.floor((totalSec % 86400) / 3600);
  const dakika = Math.floor((totalSec % 3600) / 60);
  const saniye = totalSec % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return `${gun} gün ${pad(saat)}:${pad(dakika)}:${pad(saniye)}`;
}

function isUrgent(targetMs) {
  if (!targetMs) return false;
  const diff = targetMs - Date.now();
  return diff > 0 && diff < 24 * 60 * 60 * 1000;
}

// ─── İkonlar (tasarımın inline SVG'leriyle aynı) ─────────────────────────────
const I = {
  back: (s = 20) => (<svg width={s} height={s} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="m15 6-6 6 6 6" /></svg>),
  check: (s = 13) => (<svg width={s} height={s} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="M5 12l5 5 9-11" /></svg>),
  clock: (s = 16) => (<svg width={s} height={s} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></svg>),
  truck: (s = 16) => (<svg width={s} height={s} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round"><path d="M3 13h13V6H3zM16 9h3.5L22 12v4h-6z" /><circle cx="7" cy="18" r="1.7" /><circle cx="18" cy="18" r="1.7" /></svg>),
  warn: (s = 14) => (<svg width={s} height={s} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85"><circle cx="12" cy="12" r="9" /><path d="M12 8v5M12 16h.01" strokeLinecap="round" /></svg>),
  info: (s = 14) => (<svg width={s} height={s} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85"><circle cx="12" cy="12" r="9" /><path d="M12 16v-4M12 8h.01" strokeLinecap="round" /></svg>),
  printer: (s = 19) => (<svg width={s} height={s} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round"><path d="M6 9V3h12v6M6 18H4a2 2 0 0 1-2-2v-4a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2h-2" /><rect x="6" y="14" width="12" height="7" rx="1" /></svg>),
  download: (s = 16) => (<svg width={s} height={s} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round"><path d="M12 3v12m0 0 4-4m-4 4-4-4M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" /></svg>),
  share: (s = 16) => (<svg width={s} height={s} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round"><path d="M12 15V3m0 0-4 4m4-4 4 4M8 11H6a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-6a2 2 0 0 0-2-2h-2" /></svg>),
  close: (s = 18) => (<svg width={s} height={s} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round"><path d="M5 5l14 14M19 5 5 19" /></svg>),
  photo: (s = 24) => (<svg width={s} height={s} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round"><rect x="3" y="3" width="18" height="18" rx="2" /><circle cx="8.5" cy="8.5" r="1.5" /><path d="m21 15-5-5L5 21" /></svg>),
  bag: (s = 26) => (<svg width={s} height={s} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round"><path d="M6 2 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4z" /><path d="M3 6h18" /><path d="M16 10a4 4 0 0 1-8 0" /></svg>),
};

// Kargo firması gösterimi: logo eşleşiyorsa (marketplaceOrders.js getCargoLogo) firma
// adı yerine logoyu basar; logo yoksa (ya da yüklenemezse) kısa kod rozeti + firma adına
// düşer. `key={provider}` ile kullanılır: firma değişince "yüklenemedi" durumu sıfırlanır.
function CargoBrand({ provider }) {
  const logo = getCargoLogo(provider);
  const [broken, setBroken] = React.useState(false);
  if (logo && !broken) {
    return <img src={logo} alt={provider} className="od-cargo-logo-img" loading="lazy" onError={() => setBroken(true)} />;
  }
  return (
    <>
      <span className="od-cargo-mark od-cargo-mark-code">{cargoCode(provider)}</span>
      <span className="od-cargo-brand">{provider}</span>
    </>
  );
}

// Sekme → durum rozeti etiketi + renk anahtarı.
const STATUS_PILL = {
  yeni: { label: 'Yeni', kind: 'info' },
  isleme: { label: 'İşleme Alındı', kind: 'amber' },
  tasima: { label: 'Kargoda', kind: 'info' },
  teslim: { label: 'Teslim Edildi', kind: 'ok' },
  yeniden: { label: 'Yeniden Gönderim', kind: 'warn' },
  aski: { label: 'Askıda', kind: 'neutral' },
};

// "Stok Kodu" yalnız bilgilendiriciyse: TY çoğu satırda merchantSku'yu boş
// bırakıp "merchantSku" sabitini ya da barkodun aynısını döndürüyor → gizle.
function meaningfulSku(line) {
  return line.merchantSku
    && line.merchantSku !== line.barcode
    && line.merchantSku.trim().toLocaleLowerCase('tr-TR') !== 'merchantsku'
    ? line.merchantSku : null;
}

// ─── Ürün görseli (TY fotoğrafı / placeholder) ───────────────────────────────
function PhotoSlot({ qty, src, alt }) {
  const [broken, setBroken] = React.useState(false);
  return (
    <div className="od-photo">
      <span className="od-qty">{qty}</span>
      <div className="od-slot">
        {src && !broken
          ? <img src={src} alt={alt || ''} loading="lazy" onError={() => setBroken(true)} />
          : <span className="od-slot-ph" aria-hidden="true">{I.photo(30)}</span>}
      </div>
    </div>
  );
}

// ─── Kargo barkodu (Code128) — tamamen istemci tarafı ────────────────────────
// Web "Pazaryeri Siparişleri" ekranındaki (src/orders.jsx) BarcodeModal'ın mobil
// karşılığı: cargoTrackingNumber'ı JsBarcode ile bir <canvas>'a Code128 olarak
// çizer. Dış servis / Trendyol'a yazma YOK. Barkod okunabilirliği için ZORUNLU
// siyah/beyaz (tema rengi UYGULANMAZ).
//
// iPhone'da ana ekrana eklenmiş uygulama (standalone PWA) iki yolu bozuyor, bu
// yüzden KULLANILMAZ:
//  • <a download> / data: URL ile indirme → resim geri dönüşü olmayan bir ekranda
//    açılır, uygulama kapatılıp açılmadan çıkılamaz (WebKit bug 236943).
//  • Gizli <iframe> içinden print() → iOS ya arkadaki sayfanın tamamını ya da
//    boş sayfa basar.
// Bunun yerine: görsel çizilir çizilmez PNG dosyası hazırlanır ve "Paylaş" iOS
// paylaşım sayfasını açar (Görüntüyü Kaydet / Yazdır / Niimbot). Paylaşım sayfası
// dokunuşla aynı anda açılmalı (Web Share kuralı), bu yüzden dosya ÖNCEDEN hazır.
// Dosya paylaşımı olmayan tarayıcıda (masaüstü) düğme "PNG indir" olur. "Yazdır"
// ana sayfanın kendisini basar: barkod body'ye taşınan, yalnız baskıda görünen
// bir kağıda (.od-print-sheet) konur, @media print geri kalan her şeyi gizler.
function pngFileFor(blob, ctn) {
  return new File([blob], `kargo-${ctn}.png`, { type: 'image/png' });
}

function canShareFiles() {
  try {
    return typeof navigator !== 'undefined'
      && typeof navigator.share === 'function'
      && typeof navigator.canShare === 'function'
      && navigator.canShare({ files: [new File([''], 'kargo.png', { type: 'image/png' })] });
  } catch {
    return false;
  }
}

function BarcodeModal({ order, onClose }) {
  const canvasRef = React.useRef(null);
  const [error, setError] = React.useState(false);
  // Çizilen barkodun PNG'si: baskı kağıdındaki <img> (data URL) ve paylaşım dosyası.
  const [png, setPng] = React.useState(null); // { url, blob } | null
  const [shareFiles] = React.useState(canShareFiles);
  const ctn = order?.cargoTrackingNumber || '';

  React.useEffect(() => {
    function onKey(e) { if (e.key === 'Escape') onClose(); }
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  React.useEffect(() => {
    setPng(null);
    const canvas = canvasRef.current;
    if (!canvas || !ctn) return undefined;
    try {
      JsBarcode(canvas, ctn, {
        format: 'CODE128',
        displayValue: true,   // numara çubukların altında
        fontSize: 18,
        font: 'monospace',
        textMargin: 6,
        height: 90,
        width: 3,             // modül genişliği — yüksek çözünürlük (net baskı)
        margin: 12,
        background: '#ffffff',
        lineColor: '#000000',
      });
      setError(false);
    } catch {
      setError(true);
      return undefined;
    }
    let alive = true;
    try {
      const url = canvas.toDataURL('image/png');
      canvas.toBlob((blob) => {
        if (alive && blob && url) setPng({ url, blob });
      }, 'image/png');
    } catch {
      // Görsel alınamazsa düğmeler pasif kalır; ekrandaki barkod yine okunur.
    }
    return () => { alive = false; };
  }, [ctn]);

  // Dokunuşla AYNI anda çağrılır (öncesinde await yok): iOS paylaşım sayfasını
  // yalnız doğrudan kullanıcı dokunuşunda açar.
  function handleShare() {
    if (!png || error) return;
    const file = pngFileFor(png.blob, ctn);
    if (shareFiles) {
      // Kapatma (AbortError) ya da üst üste dokunuş hatası: indirmeye DÜŞME —
      // iPhone uygulamasında indirme ekranı kilitler.
      navigator.share({ files: [file] }).catch(() => {});
      return;
    }
    const url = URL.createObjectURL(file);
    const a = document.createElement('a');
    a.href = url;
    a.download = file.name;
    a.rel = 'noopener';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function handlePrint() {
    if (!png || error) return;
    window.print();
  }

  if (!order) return null;
  // Firma değişikliği TY'de henüz onaylanmadıysa bu barkod eski firmaya ait olabilir.
  const unsettled = order.cargoChange && order.cargoChange.status !== 'applied';

  return (
    <div className="od-barcode-backdrop" onClick={onClose}>
      <div
        className="od-barcode-modal"
        onClick={e => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby="od-barcode-title"
      >
        <header className="od-barcode-head">
          <div className="od-barcode-head-txt">
            <h3 id="od-barcode-title" className="od-barcode-title">Kargo Barkodu</h3>
            <div className="od-barcode-sub">#{order.orderNumber}{order.cargoProvider ? ` · ${order.cargoProvider}` : ''}</div>
          </div>
          <button type="button" className="od-barcode-close" onClick={onClose} aria-label="Kapat">{I.close(18)}</button>
        </header>

        <div className="od-barcode-body">
          {unsettled && (
            <div className="od-barcode-warn" role="alert">
              {I.warn(15)}
              <span>
                <b>{order.cargoChange.toName}</b> geçişi {channelText(order.channel).da} henüz onaylanmadı; bu barkod önceki
                firmaya ait olabilir. Onaylandıktan sonra yazdırın.
              </span>
            </div>
          )}
          {error ? (
            <div className="od-barcode-error">Bu kargo numarası barkoda çevrilemedi: <span className="od-mono">{ctn}</span></div>
          ) : (
            <div className="od-barcode-card">
              <canvas ref={canvasRef} className="od-barcode-canvas" />
            </div>
          )}
        </div>

        <footer className="od-barcode-actions">
          <button type="button" className="od-barcode-btn od-barcode-btn-ghost" onClick={handlePrint} disabled={error || !png}>{I.printer(16)} Yazdır</button>
          <button type="button" className="od-barcode-btn od-barcode-btn-primary" onClick={handleShare} disabled={error || !png}>
            {shareFiles ? <>{I.share(16)} Paylaş</> : <>{I.download(16)} PNG indir</>}
          </button>
        </footer>
      </div>
      {png && !error && createPortal(
        <div className="od-print-sheet" aria-hidden="true">
          <img src={png.url} alt="" />
        </div>,
        document.body,
      )}
    </div>
  );
}

// ─── İşlemler alt sayfası (bottom sheet) ─────────────────────────────────────
// Web'deki ActionsMenu'nün mobil karşılığı. "Kargo Firması Değiştir" işlevsel
// (Hepsiburada'da yalnız kargoya verilmemiş pakette); "İşleme Al" hâlâ pasif.
function ActionsSheet({ onClose, onChangeCargo, cargoBlockedLabel = null }) {
  React.useEffect(() => {
    function onKey(e) { if (e.key === 'Escape') onClose(); }
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div className="od-sheet-backdrop" onClick={onClose}>
      <div className="od-sheet" onClick={e => e.stopPropagation()} role="dialog" aria-modal="true" aria-label="İşlemler">
        <div className="od-sheet-grip" aria-hidden="true" />
        <div className="od-sheet-title">İşlemler</div>
        <button type="button" className="od-sheet-item" onClick={onChangeCargo} disabled={!!cargoBlockedLabel} title={cargoBlockedLabel || undefined}>
          <span className="od-sheet-ic">{I.truck(18)}</span>
          <span className="od-sheet-item-txt">Kargo Firması Değiştir</span>
          {cargoBlockedLabel && <span className="od-sheet-soon">{cargoBlockedLabel}</span>}
        </button>
        <button type="button" className="od-sheet-item" disabled title="Yakında (Faz 2)">
          <span className="od-sheet-ic">{I.check(18)}</span>
          <span className="od-sheet-item-txt">İşleme Al</span>
          <span className="od-sheet-soon">Yakında</span>
        </button>
        <button type="button" className="od-sheet-cancel" onClick={onClose}>Vazgeç</button>
      </div>
    </div>
  );
}

// ─── "Kargo Firması Değiştir" modalı — CANLI pazaryeri yazması ───────────────
// Web'deki CargoProviderModal'ın (src/orders.jsx) mobil eşi. Operatör yeni
// firmayı seçer → onaylar → kanalın ucuna gider (Trendyol: sabit firma listesi;
// Hepsiburada: HB'nin o paket için verdiği liste — useCargoOptions). Pazaryeri
// değişikliği ASENKRON uygulayabilir: başarı "…'a iletildi" demektir; onSubmitted
// siparişi "onay bekleniyor"a çeker ve süreci Kargo Bilgileri bölümü gösterir.
// Pazaryeri isteği reddederse hatası burada gösterilir.
// marketplaceFulfillmentEnabled kapalıysa gönderim engellenir + Ayarlar'a yönlendirir.
function CargoProviderModal({ order, fulfillmentEnabled, onClose, onSubmitted }) {
  const { options, currentCode, isLoading: optionsLoading, error: optionsError } = useCargoOptions(order);
  const t = channelText(order?.channel);
  const [selected, setSelected] = React.useState(null);
  const [submitting, setSubmitting] = React.useState(false);
  const [error, setError] = React.useState(null);
  const [done, setDone] = React.useState(false);
  const closeTimer = React.useRef(null);

  React.useEffect(() => {
    function onKey(e) { if (e.key === 'Escape' && !submitting) onClose(); }
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose, submitting]);

  React.useEffect(() => () => clearTimeout(closeTimer.current), []);

  if (!order) return null;

  const change = order.cargoChange || null;
  const hasPackage = !!order.packageId;
  const blocked = !fulfillmentEnabled || !hasPackage;
  const canSubmit = !blocked && !!selected && selected !== currentCode && !submitting && !done;

  async function handleSubmit() {
    if (!canSubmit) return;
    setSubmitting(true);
    setError(null);
    try {
      const result = await requestCargoChange(order, selected);
      setDone(result?.change?.status === 'applied' ? 'applied' : 'pending');
      if (onSubmitted) onSubmitted(result);
      closeTimer.current = setTimeout(onClose, 900);
    } catch (err) {
      setError(err && err.message ? err.message : 'Kargo firması değiştirilemedi.');
      setSubmitting(false);
    }
  }

  return (
    <div className="od-cargo-backdrop" onClick={() => { if (!submitting) onClose(); }}>
      <div className="od-cargo-modal" onClick={e => e.stopPropagation()} role="dialog" aria-modal="true" aria-labelledby="od-cargo-title">
        <header className="od-cargo-head">
          <div className="od-cargo-head-txt">
            <h3 id="od-cargo-title" className="od-cargo-title">Kargo Firması Değiştir</h3>
            <div className="od-cargo-sub">
              #{order.orderNumber}
              {order.cargoProvider ? <> · Mevcut: <b>{order.cargoProvider}</b></> : null}
            </div>
          </div>
          <button type="button" className="od-cargo-close" onClick={onClose} aria-label="Kapat" disabled={submitting}>{I.close(18)}</button>
        </header>

        <div className="od-cargo-body">
          {!done && !fulfillmentEnabled && (
            <div className="od-cargo-note od-cargo-note-warn">
              {I.warn(15)}
              <span>Pazaryeri sipariş işleme <b>kapalı</b>. Bu özelliği kullanmak için <b>Ayarlar › Pazaryeri › "Pazaryeri sipariş işleme"</b> seçeneğini açın.</span>
            </div>
          )}
          {!done && fulfillmentEnabled && !hasPackage && (
            <div className="od-cargo-note od-cargo-note-warn">
              {I.warn(15)}
              <span>Bu sipariş için paket numarası bulunamadı; kargo firması değiştirilemez.</span>
            </div>
          )}
          {!done && fulfillmentEnabled && hasPackage && (
            <div className="od-cargo-note">
              {I.info(15)}
              <span>{t.name} değişikliği birkaç dakika içinde işler. Onaylanana dek ekranda <b>onay bekleniyor</b> görünür.</span>
            </div>
          )}
          {optionsLoading && <div className="od-cargo-note">{I.info(15)}<span>Kargo firmaları yükleniyor…</span></div>}
          {optionsError && <div className="od-cargo-err">{I.warn(14)} {optionsError.message || 'Kargo firmaları alınamadı.'}</div>}

          <div className="od-cargo-list" role="radiogroup" aria-label="Kargo firması seç">
            {options.map(p => {
              const isCurrent = p.code === currentCode;
              const isRequested = !isCurrent && change && change.status === 'pending' && change.toCode === p.code;
              const isSel = p.code === selected;
              return (
                <button
                  key={p.code}
                  type="button"
                  role="radio"
                  aria-checked={isSel}
                  className={'od-cargo-opt' + (isSel ? ' is-sel' : '') + (isCurrent ? ' is-current' : '')}
                  disabled={blocked || isCurrent || submitting || done}
                  onClick={() => { setSelected(p.code); setError(null); }}
                >
                  <span className="od-cargo-opt-radio" aria-hidden="true" />
                  <span className="od-cargo-opt-name">{p.name}</span>
                  {isCurrent && <span className="od-cargo-opt-cur">Mevcut</span>}
                  {isRequested && <span className="od-cargo-opt-cur">İstendi</span>}
                </button>
              );
            })}
          </div>

          {error && <div className="od-cargo-err">{I.warn(14)} {error}</div>}
        </div>

        <footer className="od-cargo-actions">
          {done ? (
            <span className="od-cargo-success" role="status">
              {I.check(15)} {done === 'applied' ? 'Kargo firması güncellendi' : `${t.a} iletildi — onay bekleniyor`}
            </span>
          ) : (
            <>
              <button type="button" className="od-cargo-btn od-cargo-btn-ghost" onClick={onClose} disabled={submitting}>Vazgeç</button>
              <button type="button" className="od-cargo-btn od-cargo-btn-primary" onClick={handleSubmit} disabled={!canSubmit}>
                {submitting ? 'Değiştiriliyor…' : 'Değiştir'}
              </button>
            </>
          )}
        </footer>
      </div>
    </div>
  );
}

// ─── Kargo firması değişikliği süreci ────────────────────────────────────────
// TY değişikliği ASENKRON uygular. Sunucu her değişikliği izler (order.cargoChange):
// pending → applied | unconfirmed. Bu ekran useCargoChangeWatcher ile beklerken
// kendiliğinden güncellenir; "yansımadı" durumunda operatör elle yeniden kontrol eder.
function CargoChangeNotice({ order, onRecheck, checking, checkError }) {
  const change = order.cargoChange;
  if (!change) return null;
  const t = channelText(order.channel);

  if (change.status === 'pending') {
    return (
      <div className="od-cchg od-cchg-pending" role="status">
        <span className="od-cchg-spin" aria-hidden="true" />
        <div className="od-cchg-body">
          <div className="od-cchg-t"><b>{change.toName}</b> için {t.name} onayı bekleniyor</div>
          <div className="od-cchg-d">İstek saati {fmtClock(change.requestedAt)}. Onaylanınca bu ekran kendiliğinden güncellenir.</div>
        </div>
      </div>
    );
  }

  if (change.status === 'applied') {
    const trackingChanged = !!change.fromTrackingNumber && !!order.cargoTrackingNumber
      && change.fromTrackingNumber !== order.cargoTrackingNumber;
    return (
      <div className="od-cchg od-cchg-ok" role="status">
        {I.check(15)}
        <div className="od-cchg-body">
          <div className="od-cchg-t">Kargo firması <b>{order.cargoProvider || change.toName}</b> olarak güncellendi</div>
          {trackingChanged && <div className="od-cchg-d">Kargo kodu da değişti; eski etiketi kullanmayın, yenisini yazdırın.</div>}
        </div>
      </div>
    );
  }

  return (
    <div className="od-cchg od-cchg-warn" role="alert">
      {I.warn(15)}
      <div className="od-cchg-body">
        <div className="od-cchg-t">{t.name} değişikliği henüz yansıtmadı</div>
        <div className="od-cchg-d">
          <b>{change.toName}</b> isteği {fmtClock(change.requestedAt)} saatinde gönderildi ama {t.name} hâlâ
          {' '}{order.cargoProvider || 'önceki firmayı'} gösteriyor.
          {change.toCode === 'TEXMP' ? ' Trendyol Express kotanız dolmuş olabilir.' : ''}
          {' '}{t.name} satıcı panelinden paketi kontrol edin.
        </div>
        {checkError && <div className="od-cchg-d od-cchg-err">{checkError}</div>}
        <button type="button" className="od-cchg-btn" onClick={onRecheck} disabled={checking}>
          {checking ? 'Kontrol ediliyor…' : 'Tekrar kontrol et'}
        </button>
      </div>
    </div>
  );
}

export function MobileOrderDetail({ order: openedOrder, onBack }) {
  const queryClient = useQueryClient();
  const [barcodeOpen, setBarcodeOpen] = React.useState(false);
  const [actionsOpen, setActionsOpen] = React.useState(false);
  const [cargoOpen, setCargoOpen] = React.useState(false);
  const [checking, setChecking] = React.useState(false);
  const [checkError, setCheckError] = React.useState(null);
  // TY yazması olduğu için marketplaceFulfillmentEnabled flag'ine bakar (web ile
  // aynı; kapalıysa modal Ayarlar'a yönlendirir).
  const settingsQuery = useQuery({ queryKey: queryKeys.settings(), queryFn: getSettings, staleTime: 60 * 1000 });
  const fulfillmentEnabled = settingsQuery.data?.marketplaceFulfillmentEnabled === true;

  // Liste ekranıyla (MobileOrders) AYNI sorgular → sipariş canlı önbellekten okunur.
  // Açılıştaki nesne dondurulmuş bir kopyadır; yalnız önbellekte bulunamazsa kullanılır.
  const ordersQuery = useMarketplaceOrders({ windowDays: ORDERS_WINDOW_DAYS }, { enabled: !!openedOrder });
  const order = findOrderIn(ordersQuery.data?.orders, openedOrder) || openedOrder;
  useCargoChangeWatcher(order ? [order] : []);

  async function recheckCargo() {
    if (!order?.packageId || checking) return;
    setChecking(true);
    setCheckError(null);
    try {
      await recheckCargoChange(queryClient, order.packageId, order.channel || 'trendyol');
    } catch (err) {
      setCheckError(err && err.message ? err.message : 'Kontrol edilemedi.');
    } finally {
      setChecking(false);
    }
  }

  // Geri sayım saniye saniye işlesin diye tik state'i (yalnız kalan süre varsa).
  const [now, setNow] = React.useState(() => Date.now());

  const remaining = order ? fmtCountdown(order.agreedDeliveryDate, now) : null;
  const showCountdown = !!remaining && (order?.tab === 'yeni' || order?.tab === 'isleme');

  React.useEffect(() => {
    if (!showCountdown) return undefined;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [showCountdown]);

  if (!order) {
    return (
      <div className="od-page">
        <header className="od-top">
          <button type="button" className="od-top-back" aria-label="Geri" onClick={onBack}>{I.back(20)}</button>
          <div className="od-top-title"><h1>Sipariş Detayı</h1></div>
          <span className="od-top-spacer" />
        </header>
        <div className="od-scroll">
          <div className="od-empty">
            <div className="od-empty-med">{I.bag(26)}</div>
            <div className="od-empty-t">Sipariş bulunamadı</div>
            <div className="od-empty-d">Listeye dönüp tekrar açmayı deneyin.</div>
          </div>
        </div>
      </div>
    );
  }

  const pill = STATUS_PILL[order.tab] || { label: 'Sipariş', kind: 'neutral' };
  const lines = order.lines && order.lines.length ? order.lines : [{ lineId: '_', quantity: 1, productName: '—' }];
  const totalQty = lines.reduce((sum, l) => sum + (Number(l.quantity) || 0), 0) || lines.length;
  const loc = [order.city, order.district].filter(Boolean).join(' · ');
  const hasDiscount = order.discount != null && Number(order.discount) > 0;
  const hasCargo = !!(order.cargoProvider || order.cargoTrackingNumber || order.cargoChange);

  // Geri sayım yoksa duruma göre uyarlanan bilgi şeridi (teslim → tarih, kargoda → firma).
  let band = null;
  if (showCountdown) {
    band = { kind: isUrgent(order.agreedDeliveryDate) ? 'warn' : 'info', icon: 'clock', label: 'Kalan Süre', value: remaining };
  } else if (order.tab === 'teslim') {
    band = { kind: 'ok', icon: 'check', label: 'Teslim Edildi', value: fmtDateLong(order.lastModifiedDate) };
  } else if (order.tab === 'tasima') {
    band = { kind: 'amber', icon: 'truck', label: 'Kargoda', value: order.cargoProvider || null };
  }
  const bandIcon = band
    ? (band.icon === 'check' ? I.check(16) : band.icon === 'truck' ? I.truck(16) : I.clock(16))
    : null;

  return (
    <div className="od-page">
      {/* ── Koyu üst başlık (sabit) ── */}
      <header className="od-top">
        <button type="button" className="od-top-back" aria-label="Geri" onClick={onBack}>{I.back(20)}</button>
        <div className="od-top-title"><h1>Sipariş Detayı</h1></div>
        <span className="od-top-spacer" />
      </header>

      {/* ── Kayan gövde ── */}
      <div className="od-scroll">
       <div className="od-zoom">

        {/* ── Sipariş Bilgileri ── */}
        <section className="od-sect">
          <div className="od-sect-head">
            <span className="od-sect-title">Sipariş Bilgileri</span>
            <span className={'od-pill od-pill-' + pill.kind}><span className="od-pill-dot" />{pill.label}</span>
          </div>

          {band && (
            <div className={'od-band od-band-' + band.kind}>
              {bandIcon}
              <span className="od-band-txt">{band.label}{band.value ? <>: <b>{band.value}</b></> : null}</span>
            </div>
          )}
          {order.returnRequested && (
            <div className="od-band od-band-warn" role="status">
              {I.warn(16)}
              <span className="od-band-txt">Müşteri iade talebi açtı</span>
            </div>
          )}

          <div className="od-info-rows">
            <div className="od-info-row">
              <span className="od-info-k">Sipariş Numarası</span>
              <span className="od-info-v">#{order.orderNumber}</span>
            </div>
            {fmtDateTime(order.orderDate) && (
              <div className="od-info-row">
                <span className="od-info-k">Sipariş Tarihi</span>
                <span className="od-info-v">{fmtDateTime(order.orderDate)}</span>
              </div>
            )}
            {order.packageId && (
              <div className="od-info-row">
                <span className="od-info-k">Paket No</span>
                <span className="od-info-v od-mono">{order.packageId}</span>
              </div>
            )}
            {order.buyerName && (
              <div className="od-info-row">
                <span className="od-info-k">Alıcı</span>
                <span className="od-info-v od-buyer-v">
                  <span className="od-buyer-name">{order.buyerName}</span>
                  {loc && <span className="od-buyer-tag">{loc}</span>}
                </span>
              </div>
            )}
          </div>
        </section>

        {/* ── Ürünler ── */}
        <section className="od-sect">
          <div className="od-sect-head">
            <span className="od-sect-title">Ürünler</span>
            <span className="od-sect-count">{totalQty} Adet</span>
          </div>

          <div className="od-items">
            {lines.map((l, i) => {
              const sku = meaningfulSku(l);
              return (
                <div className="od-item" key={l.lineId || i}>
                  <PhotoSlot qty={l.quantity} src={l.imageUrl} alt={l.productName} />
                  <div className="od-item-body">
                    {(() => {
                      const name = l.productName || l.channelTitle || l.barcode || '—';
                      return l.productUrl
                        ? <a className="od-item-name od-item-link" href={l.productUrl} target="_blank" rel="noopener noreferrer">{name}</a>
                        : <div className="od-item-name">{name}</div>;
                    })()}
                    <div className="od-attrs">
                      {l.unitPrice != null && <div className="od-attr">Birim Fiyatı: <b>{fmtTL(l.unitPrice)}</b></div>}
                      {l.barcode && <div className="od-attr">Barkod: <b>{l.barcode}</b></div>}
                      {sku && <div className="od-attr">Stok Kodu: <b>{sku}</b></div>}
                      {l.color && <div className="od-attr">Renk: <b>{l.color}</b></div>}
                      {l.size && <div className="od-attr">Beden: <b>{l.size}</b></div>}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        {/* ── Kargo Bilgileri ── */}
        {hasCargo && (
          <section className="od-sect">
            <div className="od-sect-head"><span className="od-sect-title">Kargo Bilgileri</span></div>
            <CargoChangeNotice order={order} onRecheck={recheckCargo} checking={checking} checkError={checkError} />
            {order.cargoProvider && (
              <div className="od-cargo-row">
                <span className="od-info-k">Kargo Firması</span>
                <span className="od-cargo-logo">
                  <CargoBrand key={order.cargoProvider} provider={order.cargoProvider} />
                </span>
              </div>
            )}
            {order.cargoTrackingNumber && (
              <div className="od-cargo-row">
                <span className="od-info-k">Kargo Kodu</span>
                <span className="od-cargo-code">
                  <span className="od-cargo-code-v">{order.cargoTrackingNumber}</span>
                  <span className="od-cargo-code-s">{CHANNEL_LABELS[order.channel] || 'Pazaryeri'} Anlaşmalı Kargo</span>
                </span>
              </div>
            )}
          </section>
        )}

        {/* ── Fatura Bilgileri ── */}
        {(order.saleAmount != null || order.billable != null) && (
          <section className="od-sect">
            <div className="od-sect-head">
              <span className="od-sect-title">Fatura Bilgileri</span>
              <span className={'od-inv-status ' + (order.invoiced ? 'od-inv-done' : 'od-inv-pending')}>
                {order.invoiced ? <>{I.check(13)}Faturalandı</> : <>{I.warn(14)}Fatura Bekleniyor</>}
              </span>
            </div>

            <div className="od-inv-rows">
              {order.saleAmount != null && (
                <div className="od-inv-row"><span className="od-inv-k">Satış Tutarı</span><span className={'od-inv-v' + (hasDiscount ? ' od-strike' : '')}>{fmtTL(order.saleAmount)}</span></div>
              )}
              {hasDiscount && (
                <div className="od-inv-row"><span className="od-inv-k">Satıcı İndirim Tutarı</span><span className="od-inv-v">−{fmtTL(order.discount)}</span></div>
              )}
            </div>

            {order.billable != null && (
              <div className="od-inv-total">
                <span className="od-inv-total-k">Faturalanacak Tutar</span>
                <span className="od-inv-total-v">{fmtTL(order.billable)}</span>
              </div>
            )}
          </section>
        )}
       </div>
      </div>

      {/* ── Alt sabit aksiyon çubuğu ──
          "Kargo Etiketini Yazdır" istemci tarafı barkod modalını açar (web ile
          aynı, Trendyol'a yazma yok). "İşlemler" → alt sayfa: "Kargo Firması
          Değiştir" CANLI TY yazması (web ile aynı), "İşleme Al" hâlâ pasif. */}
      <div className="od-actionbar">
        <button
          type="button"
          className="od-ab-print"
          disabled={!order.cargoTrackingNumber}
          title={order.cargoTrackingNumber ? 'Kargo barkodunu göster / yazdır' : 'Kargo numarası yok'}
          onClick={() => order.cargoTrackingNumber && setBarcodeOpen(true)}
        >
          {I.printer(19)} Kargo Etiketini Yazdır
        </button>
        <div className="od-ab-pair">
          <button type="button" className="od-ab-ghost" onClick={() => setActionsOpen(true)}>İşlemler</button>
          <button type="button" className="od-ab-primary" disabled title="Yakında (Faz 2)">
            {I.check(17)} İşleme Al
          </button>
        </div>
      </div>

      {barcodeOpen && <BarcodeModal order={order} onClose={() => setBarcodeOpen(false)} />}
      {actionsOpen && (
        <ActionsSheet
          // Hepsiburada yalnız kargoya verilmemiş pakette firma değişikliğini kabul eder.
          cargoBlockedLabel={order.channel === 'hepsiburada' && !canChangeCargo(order) ? 'Kargoya verildi' : null}
          onClose={() => setActionsOpen(false)}
          onChangeCargo={() => { setActionsOpen(false); setCargoOpen(true); }}
        />
      )}
      {cargoOpen && (
        <CargoProviderModal
          order={order}
          fulfillmentEnabled={fulfillmentEnabled}
          onClose={() => setCargoOpen(false)}
          // TY değişikliği async uygular: sipariş "onay bekleniyor"a geçer, watcher
          // yoklamayı başlatır; TY yansıtınca liste + detay birlikte güncellenir.
          onSubmitted={(result) => markCargoChangeRequested(queryClient, order, result.change, result.order || null)}
        />
      )}
    </div>
  );
}
