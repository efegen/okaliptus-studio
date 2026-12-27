-- Stok ve fiyat ekranı (mobil): Trendyol ilanı ↔ Hepsiburada ilanı eşleştirmesi.
--
-- Eski eşleştirme (0242 channel_listings) araya stüdyo kataloğundaki ürünü
-- koyuyordu ve yalnız Trendyol'u okuyordu. Burada iki mağazanın ilanı DOĞRUDAN
-- birbirine bağlanır; stüdyo kataloğuna (products) hiç dokunulmaz.
--
-- Hepsiburada ilanları da artık channel_products snapshot'ında durur
-- (channel = 'hepsiburada', external_id = hepsiburadaSku: merchantSku biçimleri
-- karışık ve değiştirilebilir, HB SKU sabittir). Trendyol'da external_id
-- eskisi gibi barkoddur.
--
-- Eşleştirme elle yapılır ve mağazalara HİÇBİR ŞEY yazmaz. Snapshot her
-- yenilemede budandığı için bağların snapshot'a yabancı anahtarı yoktur: ilan
-- listeden düşüp geri gelirse bağı korunur.
--
-- ADDITIVE: yalnız ekleme.

BEGIN;

-- Ekranın gösterdiği ek ilan bilgileri. Mevcut Trendyol satırlarında boştur,
-- ilk yenilemede dolar.
ALTER TABLE channel_products
  ADD COLUMN stock_code    text,      -- satıcı stok kodu (TY stockCode, HB merchantSku)
  ADD COLUMN barcode       text,      -- TY barkodu = external_id; HB katalog barkodu
  ADD COLUMN variant_name  text,      -- "Siyah", "20 ml"; seçeneksiz üründe boş
  ADD COLUMN variant_type  text CHECK (variant_type IN ('renk', 'koku', 'boy', 'secenek')),
  ADD COLUMN locked        boolean,   -- mağaza ilanı kilitlemiş
  ADD COLUMN lock_reason   text;      -- mağazanın yazdığı neden

-- Bir ilan en fazla bir eşe bağlanır (iki UNIQUE bunu sağlar).
CREATE TABLE marketplace_links (
  id              bigserial PRIMARY KEY,
  trendyol_id     text NOT NULL UNIQUE CHECK (char_length(trendyol_id) BETWEEN 1 AND 200),
  hepsiburada_id  text NOT NULL UNIQUE CHECK (char_length(hepsiburada_id) BETWEEN 1 AND 200),
  created_by      bigint REFERENCES users(id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);

-- "Yalnız Trendyol'da / Hepsiburada'da satıyorum" işareti: eşi yok, sorma.
CREATE TABLE marketplace_singles (
  channel      text NOT NULL CHECK (channel IN ('trendyol', 'hepsiburada')),
  external_id  text NOT NULL CHECK (char_length(external_id) BETWEEN 1 AND 200),
  created_by   bigint REFERENCES users(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (channel, external_id)
);

COMMIT;
