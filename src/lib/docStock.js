// Проведення ПРИХІДНОЇ накладної на склад за розпізнаними позиціями (ocr_data.items) — для масового
// завантаження і масової дії «Провести на склад» у «Документах». Та сама логіка, що й «Рух на складі»
// у вікні документа (resolveProduct + createStockMovement); FIFO перераховує тригер у базі.
// Лише прихід: списання (OUT) масово не проводимо — його надто легко задвоїти.
import { supabase } from './supabase'
import { qc } from './companyScope'
import { resolveProduct, createStockMovement } from './stockService'
import { getDocType } from './docgen'

const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100

// Ціни в позиціях мають бути БЕЗ ПДВ (для платника ПДВ). Якщо сума позицій дорівнює сумі документа
// з ПДВ (OCR узяв ціну з ПДВ, напр. «20 × 23 995 = 479 900» при ПДВ 79 983) — переводимо в ціни без ПДВ.
export function netPriceFactor(items, { amount, vatAmount, isVatPayer = true }) {
  const gross = Number(amount) || 0, vat = Number(vatAmount) || 0
  if (!isVatPayer || !gross || vat <= 0) return 1
  const sum = items.reduce((s, it) => s + (Number(it.quantity ?? it.qty) || 0) * (Number(it.unitPrice ?? it.unit_price ?? it.price) || 0), 0)
  const net = gross - vat
  if (!sum) return 1
  return Math.abs(sum - gross) < Math.abs(sum - net) && Math.abs(sum - gross) <= gross * 0.01 ? net / gross : 1
}

// doc: { id, type, doc_date, warehouse_date?, amount, vat_amount, ocr_data }
// Повертає { created, skipped?, failures[] }. Якщо в документа вже є рухи складу — нічого не робить (без задвоєнь).
export async function postIncomingDocStock(doc, { userId, isVatPayer = true } = {}) {
  if (getDocType(doc.type)?.direction !== 'incoming' || doc.type !== 'incomingWaybill') return { created: 0, skipped: 'не прихідна накладна', failures: [] }
  const items = Array.isArray(doc.ocr_data?.items) ? doc.ocr_data.items : []
  if (!items.length) return { created: 0, skipped: 'немає розпізнаних позицій', failures: [] }
  const { count } = await qc('stock_movements').select('id', { count: 'exact', head: true }).eq('document_id', doc.id)
  if (count) return { created: 0, skipped: 'вже проведено на склад', failures: [] }

  const k = netPriceFactor(items, { amount: doc.amount, vatAmount: doc.vat_amount, isVatPayer })
  const date = doc.warehouse_date || doc.doc_date
  const label = getDocType(doc.type)?.label || 'Прихідна накладна'
  const failures = [], productIds = []
  let created = 0
  for (const [idx, it] of items.entries()) {
    const qty = Number(it.quantity ?? it.qty) || 0
    if (!it.name) continue
    if (!qty) { failures.push(`«${it.name}»: немає кількості`); continue }
    const raw = Number(it.unitPrice ?? it.unit_price ?? it.price) || null
    const price = raw ? r2(raw * k) : null
    try {
      const resolved = await resolveProduct(it.name, it.unit, price, userId, it.sku ?? it.code ?? null)
      if (!resolved?.productId) { failures.push(`«${it.name}»: не вдалося знайти/створити товар`); continue }
      productIds.push(resolved.productId)
      await createStockMovement({
        productId: resolved.productId, type: 'in', quantity: qty, price,
        total: price ? r2(qty * price) : (k === 1 ? Number(it.amount) || null : null),
        documentId: doc.id, date, description: `${label}: ${it.name}`.slice(0, 200), userId, docLine: idx + 1,
      })
      created++
    } catch (e) {
      failures.push(`«${it.name}»: ${e.message}`)
    }
  }
  // товар із приходом — фізичний товар (як у вікні документа): «Розхідний» → «Товар»
  if (productIds.length) await supabase.from('products').update({ product_type: 'goods' }).in('id', productIds).eq('product_type', 'expense')
  return { created, failures, vatFixed: k !== 1 }
}
