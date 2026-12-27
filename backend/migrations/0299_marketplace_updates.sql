-- Stok ve fiyat ekranı (mobil): panelden mağazaya yazılan değişiklikler ve sonuçları.
--
-- İki mağaza da güncellemeyi ASENKRON uygular: istek kabul edilir, sonuç sonra
-- sorulur, değer daha sonra ilanda görünür. Her satır tek bir ilanın tek bir
-- değerini (stok ya da fiyat) izler. Süreç yeniden başlasa da ekran "gidiyor mu,
-- yansıdı mı" sorusunu buradan yanıtlar.
--
-- status:
--   sending     → satır yazıldı, istek mağazaya gidiyor
--   sent        → mağaza isteği aldı (batch_id) ya da yanıt belirsiz kaldı
--   accepted    → mağaza kalemi kabul etti, değer henüz ilanda görünmedi
--   applied     → yeni değer mağazadan GERİ OKUNDU
--   rejected    → mağaza kabul etmedi (reason)
--   unconfirmed → 10 dakikada görünmedi
--
-- marketplace_edit_enabled: mağazaya yazmanın ana anahtarı. DEFAULT false; açılana
-- kadar ekran yalnız okur. Eski marketplace_stock_push_enabled (0247) ile İLGİSİ YOK
-- (o, uykudaki otomatik stok gönderimini açar).
--
-- ADDITIVE: yalnız ekleme.

BEGIN;

ALTER TABLE studio_settings
  ADD COLUMN marketplace_edit_enabled boolean NOT NULL DEFAULT false;

CREATE TABLE marketplace_updates (
  id            bigserial PRIMARY KEY,
  channel       text NOT NULL CHECK (channel IN ('trendyol', 'hepsiburada')),
  external_id   text NOT NULL CHECK (char_length(external_id) BETWEEN 1 AND 200),
  kind          text NOT NULL CHECK (kind IN ('stock', 'price')),
  old_value     numeric(12,2),
  new_value     numeric(12,2) NOT NULL CHECK (new_value >= 0),
  status        text NOT NULL DEFAULT 'sending'
                CHECK (status IN ('sending', 'sent', 'accepted', 'applied', 'rejected', 'unconfirmed')),
  batch_id      text,
  reason        text,
  requested_by  bigint REFERENCES users(id) ON DELETE SET NULL,
  requested_at  timestamptz NOT NULL DEFAULT now(),
  checked_at    timestamptz,
  settled_at    timestamptz,
  dismissed_at  timestamptz
);

-- Bir değerin önceki gönderimi bitmeden ikincisi başlayamaz.
CREATE UNIQUE INDEX uq_marketplace_updates_pending
  ON marketplace_updates (channel, external_id, kind)
  WHERE status IN ('sending', 'sent', 'accepted');

CREATE INDEX idx_marketplace_updates_latest
  ON marketplace_updates (channel, external_id, kind, id DESC);

COMMIT;
