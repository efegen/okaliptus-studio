/**
 * SMOKE 29 — Bundle (paket) stok modeli (Model C / Faz 1.5, v1.6)
 *
 * Türev stok + POS bileşen patlatma + setStock reddi + iç içe yasağı gerçek DB ile
 * test edilir.
 *
 * Senaryo:
 *   1. C1(bileşen, stok 10), C2(bileşen, stok 6); flag'ler aç.
 *   2. B(paket) = [C1×1, C2×2] → türev on_hand = min(10, floor(6/2)=3) = 3.
 *   3. setStock(B) → reddedilir (paket stoğu elle ayarlanamaz).
 *   4. POS satışı B×2 → C1 8, C2 2, B min(8,1)=1; satış kalemi PAKET adıyla (bileşen değil).
 *   5. setStock(C1,10) serbest → C1 10, B min(10,1)=1.
 *   6. İç içe yasağı: paketi başka pakete bileşen yapmak + bileşeni paket yapmak → red.
 *   7. Bileşeni olmayan paket → türev on_hand 0.
 *
 * ÇALIŞTIRMA: cd backend && npx tsx scripts/smoke/29-bundle-stock.ts
 */

import { createStudent } from "../../src/services/students.service.js";
import { createProduct } from "../../src/services/products.service.js";
import { createProductSale, getProductSaleById } from "../../src/services/product-sales.service.js";
import { adjustProductStock } from "../../src/services/stock.service.js";
import { setBundle, getBundle } from "../../src/services/bundle-components.service.js";
import { getSettings, updateSettings } from "../../src/services/settings.service.js";
import { pool } from "../../src/db/connection.js";
import {
  section, step, info, assert, assertEqual,
  assertRejects, cleanupSmoke, closePool, ok, getActorUserId,
} from "./_shared.js";

async function run(): Promise<void> {
  const studentIds: string[] = [];
  const productIds: string[] = [];
  const stamp = Date.now().toString();
  const BC_B = `SMK29_B_${stamp}`;   // paket TY barkodu
  const BC_E = `SMK29_E_${stamp}`;   // bileşensiz paket barkodu

  const before = await getSettings();
  const origStock = before.stockTrackingEnabled;

  async function eff(productId: string): Promise<number> {
    const r = await pool.query<{ on_hand: number }>(
      `SELECT on_hand FROM v_product_effective_stock WHERE product_id = $1`, [productId],
    );
    return Number(r.rows[0]?.on_hand ?? NaN);
  }

  try {
    section("SMOKE 29 — Bundle (paket) stok modeli (Faz 1.5)");
    const actorUserId = await getActorUserId();

    step("Bileşenler C1(10), C2(6) + flag'ler...");
    const c1 = await createProduct({ name: "SMK29 Bileşen 1", price: "50.00" });
    const c2 = await createProduct({ name: "SMK29 Bileşen 2", price: "30.00" });
    productIds.push(c1.id, c2.id);
    await updateSettings({ stockTrackingEnabled: true }, actorUserId);
    await adjustProductStock({ productId: c1.id, newOnHand: 10, note: "açılış", actorUserId });
    await adjustProductStock({ productId: c2.id, newOnHand: 6, note: "açılış", actorUserId });

    step("Paket B = [C1×1, C2×2] → türev on_hand min(10, floor(6/2)=3) = 3...");
    const b = await createProduct({ name: "SMK29 Paket B", price: "200.00", barcode: BC_B });
    productIds.push(b.id);
    const bundleView = await setBundle(b.id, [{ productId: c1.id, quantity: 1 }, { productId: c2.id, quantity: 2 }], actorUserId);
    assertEqual(bundleView.isBundle, true, "B paket oldu");
    assertEqual(bundleView.components.length, 2, "B'nin 2 bileşeni");
    assertEqual(await eff(b.id), 3, "B türev stok = min(10, 3) = 3");

    step("setStock(B) → reddedilir (paket stoğu elle ayarlanamaz)...");
    await assertRejects(
      () => adjustProductStock({ productId: b.id, newOnHand: 5, actorUserId }),
      "VALIDATION_ERROR", "pakete elle setStock yasak",
    );

    step("POS satışı B×2 → bileşenler düşer (C1-2, C2-4)...");
    const student = await createStudent({ fullName: "SMK29_Student", phone: "+90 555 029 0001" });
    studentIds.push(student.id);
    const sale = await createProductSale({
      studentId: student.id,
      soldAt: new Date().toISOString(),
      items: [{ productId: Number(b.id), quantity: 2 }],
      actorUserId,
    });
    assertEqual(await eff(c1.id), 8, "C1 10→8 (paket×2 × 1)");
    assertEqual(await eff(c2.id), 2, "C2 6→2 (paket×2 × 2)");
    assertEqual(await eff(b.id), 1, "B türev min(8, floor(2/2)=1) = 1");
    const saleFull = await getProductSaleById(sale.id);
    assertEqual(saleFull.items.length, 1, "satışta tek kalem");
    assertEqual(String(saleFull.items[0].product_id), String(b.id), "kalem PAKET ürünü (bileşen değil)");

    step("setStock(C1,10) SERBEST (bileşen) → B yeniden türer...");
    await adjustProductStock({ productId: c1.id, newOnHand: 10, note: "yeniden dolum", actorUserId });
    assertEqual(await eff(c1.id), 10, "C1 = 10");
    assertEqual(await eff(b.id), 1, "B min(10, floor(2/2)=1) = 1");

    step("İç içe paket yasağı...");
    const b2 = await createProduct({ name: "SMK29 Paket B2", price: "150.00" });
    productIds.push(b2.id);
    await setBundle(b2.id, [{ productId: c1.id, quantity: 1 }], actorUserId); // B2 de paket (C1 paylaşımlı)
    await assertRejects(
      () => setBundle(b.id, [{ productId: b2.id, quantity: 1 }], actorUserId),
      "VALIDATION_ERROR", "paket başka paketi bileşen olarak içeremez",
    );
    await assertRejects(
      () => setBundle(c1.id, [{ productId: c2.id, quantity: 1 }], actorUserId),
      "VALIDATION_ERROR", "başka paketin bileşeni paket yapılamaz",
    );

    step("Bileşensiz paket → türev on_hand 0...");
    const bEmpty = await createProduct({ name: "SMK29 Boş Paket", price: "99.00", barcode: BC_E });
    productIds.push(bEmpty.id);
    await setBundle(bEmpty.id, [], actorUserId);
    assertEqual(await eff(bEmpty.id), 0, "bileşensiz paket on_hand = 0");

    ok("\nSMOKE 29 — TÜM ADIMLAR BAŞARILI ✓");
  } finally {
    try {
      await updateSettings({ stockTrackingEnabled: origStock });
    } catch { /* yut */ }
    await cleanupSmoke(studentIds); // öğrenci + satış soft-delete
    if (productIds.length > 0) {
      await pool.query(`UPDATE product_sale_items SET product_id = NULL WHERE product_id = ANY($1::bigint[])`, [productIds]);
      await pool.query(`DELETE FROM stock_movements WHERE product_id = ANY($1::bigint[])`, [productIds]);
    }
    if (productIds.length > 0) {
      await pool.query(`DELETE FROM bundle_components WHERE bundle_product_id = ANY($1::bigint[]) OR component_product_id = ANY($1::bigint[])`, [productIds]);
      await pool.query(`DELETE FROM products WHERE id = ANY($1::bigint[])`, [productIds]);
    }
    await closePool();
  }
}

run().catch((err) => {
  console.error("\n💥 Beklenmeyen hata:", err);
  process.exit(1);
});
