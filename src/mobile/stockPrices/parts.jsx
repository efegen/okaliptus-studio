import React from 'react';
import { STORES } from './stockPriceModel';

function Svg({ size = 20, strokeWidth = 1.8, children, ...rest }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={strokeWidth}
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...rest}>
      {children}
    </svg>
  );
}

export const StkIcon = {
  Back: (p) => <Svg size={22} {...p}><path d="m15 6-6 6 6 6" /></Svg>,
  Search: (p) => <Svg {...p}><path d="M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM20 20l-3.5-3.5" /></Svg>,
  Close: (p) => <Svg {...p}><path d="M6 6l12 12M18 6 6 18" /></Svg>,
  Right: (p) => <Svg size={15} strokeWidth={2} {...p}><path d="M5 12h14M13 6l6 6-6 6" /></Svg>,
  Down: (p) => <Svg size={16} strokeWidth={2} {...p}><path d="m6 9 6 6 6-6" /></Svg>,
  Check: (p) => <Svg size={18} {...p}><path d="m5 12 4.5 4.5L19 7" /></Svg>,
  Minus: (p) => <Svg size={18} {...p}><path d="M5 12h14" /></Svg>,
  Plus: (p) => <Svg size={18} {...p}><path d="M5 12h14M12 5v14" /></Svg>,
  Out: (p) => <Svg size={12} {...p}><path d="M8 6h10v10M18 6 6.5 17.5" /></Svg>,
  Photo: (p) => <Svg {...p}><path d="M5 3.5h14a1.5 1.5 0 0 1 1.5 1.5v14a1.5 1.5 0 0 1-1.5 1.5H5A1.5 1.5 0 0 1 3.5 19V5A1.5 1.5 0 0 1 5 3.5zM9 10.6a1.8 1.8 0 1 0 0-3.6 1.8 1.8 0 0 0 0 3.6zM20.3 15.2l-4-4L6.6 20.4" /></Svg>,
};

/** Mağazanın renkli karesi; yanında adı yazmıyorsa `label` ile okunur. */
export function StoreDot({ store, label = false }) {
  return (
    <span
      className={`stk-dot is-${STORES[store].tone}`}
      {...(label ? { role: 'img', 'aria-label': STORES[store].name } : { 'aria-hidden': true })}
    />
  );
}

// İki mağazanın görsel sunucusu da istenen boyda kopya verir (Trendyol
// …/mnresize/<en>/<boy>/…, Hepsiburada …/s/<n>/<en>/…). Vermezse aşağıda asıl görsele dönülür.
function resized(url, width) {
  const hb = url.replace(/^(https:\/\/productimages\.hepsiburada\.net\/s\/\d+)\/\d+\//, `$1/${width}/`);
  return hb.replace(/^(https:\/\/[^/]*dsmcdn\.com)\/(?!mnresize\/)/, `$1/mnresize/${width}/${width * 1.5}/`);
}

/** Ürün fotoğrafı; yoksa ya da açılmazsa yer tutucu. */
export function Photo({ src, alt = '', width = 160, className = '', iconSize = 18, children }) {
  const [step, setStep] = React.useState(0); // 0 küçük kopya, 1 asıl görsel, 2 yok
  React.useEffect(() => setStep(0), [src]);
  if (src && step < 2) {
    return (
      <img className={`stk-photo ${className}`} src={step === 0 ? resized(src, width) : src} alt={alt}
        loading="lazy" decoding="async" onError={() => setStep((s) => s + 1)} />
    );
  }
  return (
    <span className={`stk-photo is-empty ${className}`} role="img" aria-label="Fotoğraf yok">
      <StkIcon.Photo size={iconSize} />
      {children}
    </span>
  );
}
