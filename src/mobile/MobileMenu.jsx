import React from 'react';
import { Icon } from '../layout';
import { initials } from '../data';
import { canSeePage, roleLabel } from '../permissions';
import { MobilePushRow } from './MobilePushRow';

// Mobil "Menü" sayfası — Yaklaşım A (Gruplu ayarlar). Üstte tıklanamaz profil
// kartı (yalnız kimlik), altında iOS tarzı bölümlü liste: renkli ikon karosu +
// etiket + chevron. Alt navigasyon çubuğu bu ekranın parçası değil; global
// shell (BottomTabBar) sağlar.

// Site (ziyaret istatistikleri) satırının ikonu: sütun grafik.
const SiteStatsIcon = (p) => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" {...p}>
    <path d="M4 20V10" /><path d="M10 20V4" /><path d="M16 20v-7" /><path d="M22 20H2" />
  </svg>
);

const SECTIONS = [
  {
    label: 'Stüdyo',
    items: [
      { id: 'catalog', label: 'Dersler ve Eğitmenler', icon: Icon.Layers, tone: 'sage' },
      { id: 'products', label: 'Ürünler', icon: Icon.Tag, tone: 'amber' },
      { id: 'stock-prices', label: 'Stok ve fiyat', icon: Icon.Box, tone: 'blue' },
    ],
  },
  {
    label: 'Kayıtlar',
    items: [
      { id: 'finance', label: 'Finans', icon: Icon.Wallet, tone: 'sage' },
      { id: 'movements', label: 'Hareketler', icon: Icon.Repeat, tone: 'blue' },
      { id: 'site-stats', label: 'Site', icon: SiteStatsIcon, tone: 'amber' },
    ],
  },
  {
    label: 'Genel',
    items: [
      { id: 'users', label: 'Kullanıcılar', icon: Icon.Users, tone: 'blue' },
      { id: 'settings', label: 'Ayarlar', icon: Icon.Settings, tone: 'neutral' },
    ],
  },
];

export function MobileMenu({ user, onNavigate, onLogout }) {
  const displayName = user?.displayName || 'Operatör';
  const avatarText = user?.displayName ? initials(user.displayName) : '·';
  const role = user?.role;

  // Rol-bazlı süzme: erişilemeyen menü kalemleri (ör. asistan için Finans /
  // Hareketler / Ayarlar / Katalog) hiç gösterilmez; boşalan bölüm de düşer.
  const sections = SECTIONS
    .map(sec => ({ ...sec, items: sec.items.filter(it => canSeePage(role, it.id)) }))
    .filter(sec => sec.items.length > 0);

  return (
    <div className="mobile-menu">
      <h1 className="mobile-menu-title">Menü</h1>

      <div className="mobile-menu-profile">
        <span className="mobile-menu-avatar" aria-hidden="true">{avatarText}</span>
        <span className="mobile-menu-profile-tx">
          <span className="mobile-menu-profile-name">{displayName}</span>
          <span className="mobile-menu-profile-sub">Okaliptus Studio · {roleLabel(role)}</span>
        </span>
      </div>

      {sections.map(sec => (
        <div className="mobile-menu-group" key={sec.label}>
          <p className="mobile-menu-group-lbl">{sec.label}</p>
          <div className="mobile-menu-card" role="list">
            {sec.items.map(it => {
              const I = it.icon;
              return (
                <button
                  key={it.id}
                  type="button"
                  role="listitem"
                  className="mobile-menu-row"
                  onClick={() => onNavigate(it.id)}
                >
                  <span className={'mobile-menu-tile tone-' + it.tone} aria-hidden="true">
                    <I width="19" height="19" />
                  </span>
                  <span className="mobile-menu-row-label">{it.label}</span>
                  <span className="mobile-menu-row-chev" aria-hidden="true">
                    <Icon.ChevronR width="17" height="17" />
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      ))}

      {/* Bildirim izni normalde Ayarlar'daki kartta; Ayarlar'ı göremeyen roller
          (asistan) cihaz iznini buradan açar. Tür/alıcı seçimi owner'da kalır. */}
      {!canSeePage(role, 'settings') && <MobilePushRow />}

      <div className="mobile-menu-card mobile-menu-card-logout">
        <button type="button" className="mobile-menu-row is-danger" onClick={onLogout}>
          <span className="mobile-menu-tile tone-red" aria-hidden="true">
            <Icon.LogOut width="19" height="19" />
          </span>
          <span className="mobile-menu-row-label">Çıkış yap</span>
        </button>
      </div>
    </div>
  );
}
