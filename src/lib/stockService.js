import { supabase } from './supabase'
import { qc, withCompany } from './companyScope'
import { todayKyiv } from './dates'

// ── Кеш аліасів (оновлюється раз на 2 хвилини) ──
let _aliasCache = null
let _aliasCacheTime = 0
const ALIAS_CACHE_TTL = 120000

async function getCachedAliases() {
  if (_aliasCache && Date.now() - _aliasCacheTime < ALIAS_CACHE_TTL) return _aliasCache
  const { data } = await supabase.from('product_aliases').select('product_id, normalized')
  _aliasCache = data || []
  _aliasCacheTime = Date.now()
  return _aliasCache
}

export function invalidateAliasCache() { _aliasCache = null }

// ── Маппінг типу документу → напрям складського руху ──
const DOC_TYPE_STOCK_MAP = {
  'прибуткова накладна': 'in',
  'рахунок-фактура': 'in',
  'рахунок': 'in',
  'акт прийому-передачі': 'in',
  'товарна накладна': 'in',     // incoming by default
  'повернення від клієнта': 'in',
  'видаткова накладна': 'out',
  'акт наданих послуг': 'out',
  'акт виконаних робіт': 'out',
  'повернення постачальнику': 'out',
}

// ── Нормалізація назви продукту ──
export function normalizeName(name) {
  if (!name) return ''
  return name
    .toLowerCase()
    .replace(/[«»""''"`]/g, '')       // прибрати лапки
    .replace(/[()[\]{},;:!?]/g, ' ')  // пунктуація → пробіл
    .replace(/[\/\\]/g, ' ')          // слеші → пробіл
    .replace(/\s+/g, ' ')             // колапс пробілів
    .trim()
    .split(' ')
    .filter(Boolean)
    .sort()                           // сортувати слова (порядок не важливий)
    .join(' ')
}

// ── Визначити напрям руху на складі ──
// docRole = головний індикатор (incoming = ми отримали = прихід, outgoing = ми видали = видача)
// docType використовується тільки як fallback коли docRole не вказаний
export function getMovementType(docType, docRole) {
  // docRole — джерело правди
  // "Видаткова накладна" від постачальника (incoming) = прихід на склад
  // "Видаткова накладна" від нас клієнту (outgoing) = видача зі складу
  if (docRole === 'outgoing') return 'out'
  if (docRole === 'incoming') return 'in'

  // Fallback на docType (тільки коли docRole не вказаний)
  if (docType) {
    const normalized = docType.toLowerCase().trim()
    if (DOC_TYPE_STOCK_MAP[normalized]) return DOC_TYPE_STOCK_MAP[normalized]
    for (const [key, direction] of Object.entries(DOC_TYPE_STOCK_MAP)) {
      if (normalized.includes(key) || key.includes(normalized)) return direction
    }
  }

  return 'in' // default = прихід
}

// ── Порівняти два нормалізовані рядки (нечітко) ──
function fuzzyMatch(a, b) {
  if (a === b) return true
  // Один містить інший (коротший ≥ 80% довшого)
  const wordsA = a.split(' ')
  const wordsB = b.split(' ')
  const longer = wordsA.length >= wordsB.length ? wordsA : wordsB
  const shorter = wordsA.length < wordsB.length ? wordsA : wordsB
  // Мінімум 3 спільних слова і ≥ 75% збіг
  const common = shorter.filter(w => longer.includes(w))
  return common.length >= 3 && common.length >= shorter.length * 0.75
}

// ── Знайти продукт по назві (НЕ створює!) — для підтвердження ──
export async function matchProduct(name) {
  if (!name?.trim()) return { matchType: 'none' }

  const normalized = normalizeName(name)
  if (!normalized) return { matchType: 'none' }

  // 1. Точний збіг по aliases
  const { data: alias } = await supabase
    .from('product_aliases')
    .select('product_id')
    .eq('normalized', normalized)
    .maybeSingle()

  if (alias?.product_id) {
    const { data: prod } = await supabase.from('products')
      .select('id, name, product_type').eq('id', alias.product_id).maybeSingle()
    if (prod) return { productId: prod.id, productName: prod.name, productType: prod.product_type, matchType: 'exact' }
  }

  // 2. Fuzzy збіг по aliases (кешовано)
  const allAliases = await getCachedAliases()
  const fuzzyHit = allAliases.find(a => fuzzyMatch(normalized, a.normalized))
  if (fuzzyHit?.product_id) {
    const { data: prod } = await supabase.from('products')
      .select('id, name, product_type').eq('id', fuzzyHit.product_id).maybeSingle()
    if (prod) return { productId: prod.id, productName: prod.name, productType: prod.product_type, matchType: 'fuzzy' }
  }

  // 3. Пошук по назві продукту
  const { data: existing } = await supabase.from('products')
    .select('id, name, product_type').eq('status', 'active')
    .ilike('name', name.trim()).maybeSingle()

  if (existing) return { productId: existing.id, productName: existing.name, productType: existing.product_type, matchType: 'fuzzy' }

  return { matchType: 'none' }
}

// ── Знайти або створити продукт по назві (через aliases) ──
export async function resolveProduct(name, unit, price, userId, sku = null) {
  if (!name?.trim()) return null

  const normalized = normalizeName(name)
  if (!normalized) return null
  const skuT = (sku == null ? '' : String(sku)).trim() || null

  // Бекфіл артикулу/ціни для знайденого продукту (артикул лише якщо ще порожній)
  const backfill = async (id) => {
    if (price) await supabase.from('products').update({ buy_price: price }).eq('id', id).is('buy_price', null)
    if (skuT && !isUktzed) await supabase.from('products').update({ sku: skuT }).eq('id', id).is('sku', null)
  }

  // 0. Збіг за артикулом (точний) — найнадійніший.
  //    ЗАХИСТ: матчимо лише якщо артикул схожий на реальний код (містить цифру).
  //    Інакше бренд у полі артикулу (напр. AI поставив «Мега-Кабель» усім кабелям)
  //    зліплює зовсім різні товари в один. Реальні артикули майже завжди мають цифру.
  //    Код УКТЗЕД (напр. 8471300000 / «8471 30 00 00» — однаковий для ВСІХ ноутбуків) — не артикул:
  //    OCR інколи кладе його в «артикул», і різні товари (ноутбук/телефон/телевізор) склеювались в один.
  const isUktzed = skuT && /^\d{4}\s?\d{2}\s?\d{2}\s?\d{2}$/.test(skuT)
  const skuLooksReal = skuT && /\d/.test(skuT) && !isUktzed
  if (skuLooksReal) {
    const { data: bySku } = await supabase.from('products')
      .select('id').eq('sku', skuT).eq('status', 'active').limit(1).maybeSingle()
    if (bySku?.id) {
      await supabase.from('product_aliases').upsert({ product_id: bySku.id, alias: name.trim(), normalized }, { onConflict: 'normalized', ignoreDuplicates: true })
      await backfill(bySku.id)
      return { productId: bySku.id, isNew: false }
    }
  }

  // 1. Точний збіг по aliases
  const { data: alias } = await supabase
    .from('product_aliases')
    .select('product_id')
    .eq('normalized', normalized)
    .maybeSingle()

  if (alias?.product_id) {
    await backfill(alias.product_id)
    return { productId: alias.product_id, isNew: false }
  }

  // 2. (ВИМКНЕНО) Нечіткий збіг по aliases — призводив до зліплювання РІЗНИХ моделей
  //    (напр. Ajax DoorProtect/FireProtect/MotionProtect мають багато спільних слів).
  //    Покладаємось на артикул (0), точний синонім (1) і точну назву (3).

  // 3. Пошук по назві продукту (fallback для старих продуктів без aliases)
  const { data: existing } = await supabase
    .from('products')
    .select('id')
    .eq('status', 'active')
    .ilike('name', name.trim())
    .maybeSingle()

  if (existing?.id) {
    await supabase.from('product_aliases').upsert({
      product_id: existing.id, alias: name.trim(), normalized,
    }, { onConflict: 'normalized', ignoreDuplicates: true })

    await backfill(existing.id)
    return { productId: existing.id, isNew: false }
  }

  // 4. Створити новий продукт + alias
  const { data: newProd, error: insErr } = await supabase.from('products').insert({
    name: name.trim(),
    sku: isUktzed ? null : skuT,
    unit: unit || 'шт',
    buy_price: price || null,
    status: 'active',
    created_by: userId,
  }).select('id').single()

  if (insErr) throw new Error(`Не вдалося створити товар «${name.trim()}»: ${insErr.message}`)
  if (!newProd?.id) return null

  await supabase.from('product_aliases').upsert({
    product_id: newProd.id, alias: name.trim(), normalized,
  }, { onConflict: 'normalized', ignoreDuplicates: true })

  return { productId: newProd.id, isNew: true }
}

// ── Собівартість продажу = ціна ОСТАННЬОЇ закупівлі (рішення №16 у CONTEXT.md) ──
// Найсвіжіший прихід товару з документом (cost_price або ціна, NET) на дату продажу; якщо таких немає —
// будь-який прихід; далі — закупівельна ціна з довідника. Так рахує і звіт «Рентабельність»
// (раніше нові продажі отримували FIFO-собівартість і звіт розходився до перерахунку скриптом).
export async function getLastPurchaseCost(productId, onDate = null) {
  if (!productId) return null
  let q = qc('stock_movements').select('price, cost_price, date, document_id, created_at')
    .eq('product_id', productId).eq('type', 'in')
  if (onDate) q = q.lte('date', onDate)
  const { data, error } = await q.order('date', { ascending: false }).order('created_at', { ascending: false }).limit(50)
  if (error) throw new Error(error.message)
  const unit = (m) => Number(m.cost_price) || Number(m.price) || 0
  const withDoc = (data || []).find(m => m.document_id && unit(m) > 0)
  const any = (data || []).find(m => unit(m) > 0)
  if (withDoc || any) return unit(withDoc || any)
  return null // без приходів собівартість невідома (довідник buy_price не беремо — там могла бути ціна продажу)
}

// ── FIFO собівартість (використовується для компонентів збірки) ──
export async function getFifoCost(productId, quantity) {
  if (!productId || !quantity) return null

  // Всі IN рухи по даті (FIFO)
  const { data: inMovs } = await qc('stock_movements')
    .select('id, quantity, price, date')
    .eq('product_id', productId).eq('type', 'in')
    .order('date').order('created_at')

  // Всі OUT рухи з cost_price (вже розподілені)
  const { data: outMovs } = await qc('stock_movements')
    .select('id, quantity, cost_price')
    .eq('product_id', productId).eq('type', 'out')
    .not('cost_price', 'is', null)

  if (!inMovs?.length) return null

  // Розрахувати скільки з кожного IN вже спожито
  const consumed = {} // inMov.id → consumed qty
  ;(inMovs || []).forEach(m => { consumed[m.id] = 0 })

  // Розподілити існуючі OUT по IN (FIFO)
  let outRemaining = (outMovs || []).map(m => ({ ...m, remaining: parseFloat(m.quantity) || 0 }))
  for (const inMov of inMovs) {
    const inQty = parseFloat(inMov.quantity) || 0
    let available = inQty
    for (const out of outRemaining) {
      if (out.remaining <= 0) continue
      const take = Math.min(available, out.remaining)
      consumed[inMov.id] += take
      out.remaining -= take
      available -= take
      if (available <= 0) break
    }
  }

  // Тепер розподілити нові quantity по залишках IN (FIFO)
  let needQty = parseFloat(quantity)
  let totalCost = 0
  let totalQty = 0

  for (const inMov of inMovs) {
    if (needQty <= 0) break
    const inQty = parseFloat(inMov.quantity) || 0
    const available = inQty - (consumed[inMov.id] || 0)
    if (available <= 0) continue

    const take = Math.min(available, needQty)
    const unitPrice = parseFloat(inMov.price) || 0
    totalCost += take * unitPrice
    totalQty += take
    needQty -= take
  }

  if (totalQty <= 0) return null
  return totalCost / totalQty // середньозважена FIFO ціна
}

// ── Створити складський рух (ідемпотентно) ──
export async function createStockMovement({
  productId, type, quantity, price, total,
  bankTransactionId, transactionItemId, documentId, orderId, supplierOrderId, date, description, userId, docLine
}) {
  if (!productId || !quantity || quantity <= 0) return null
  // Не створювати сироти без bank_transaction (крім ручних рухів та документів)
  if (!bankTransactionId && transactionItemId) {
    console.warn('Пропущено stock_movement без bank_transaction_id для item:', transactionItemId)
    return null
  }
  // Дозволити рухи з source='document' або 'manual' без bank_transaction

  // Перевірити дублікат по transaction_item_id
  if (transactionItemId) {
    const { data: existing } = await supabase
      .from('stock_movements')
      .select('id')
      .eq('transaction_item_id', transactionItemId)
      .maybeSingle()
    if (existing) return existing // вже створений
  }

  // Для OUT рухів — собівартість за останньою закупівлею (рішення №16)
  let costPrice = null
  if (type === 'out') {
    costPrice = await getLastPurchaseCost(productId, date || null)
  }

  // doc_line — номер позиції в документі (076): по ньому ручна прив'язка знаходить рядок після перезбереження
  const row = withCompany({
    product_id: productId,
    type: type || 'in',
    quantity,
    price: price || null,
    total: total || null,
    cost_price: costPrice,
    bank_transaction_id: bankTransactionId || null,
    transaction_item_id: transactionItemId || null,
    document_id: documentId || null,
    order_id: orderId || null,
    supplier_order_id: supplierOrderId || null,
    date: date || todayKyiv(),
    description: description || null,
    source: bankTransactionId ? 'auto' : documentId ? 'document' : 'manual',
    created_by: userId,
    ...(docLine ? { doc_line: docLine } : {}),
  })
  let { data: movement, error } = await qc('stock_movements').insert(row).select('id').single()
  if (error && docLine && /doc_line/.test(error.message || '')) {   // до міграції 076
    const { doc_line, ...rest } = row
    ;({ data: movement, error } = await qc('stock_movements').insert(rest).select('id').single())
  }

  if (error) {
    if (error.code === '23505') return null // дублікат — не критично, пропускаємо
    // Раніше помилку ковтали (console.warn + return null) → рух тихо не створювався.
    // Тепер кидаємо, щоб причина (закритий період / RLS / обмеження) була видима користувачу.
    throw new Error(error.message)
  }

  return movement
}

// ── Перерахувати cost_price для всіх існуючих OUT рухів (FIFO) ──
export async function backfillCostPrices() {
  // Отримати всі продукти з OUT рухами
  const { data: products } = await supabase.from('products')
    .select('id').eq('status', 'active')

  let updated = 0, errors = 0

  for (const prod of (products || [])) {
    try {
      // Всі IN рухи (FIFO по даті)
      const { data: inMovs } = await qc('stock_movements')
        .select('id, quantity, price')
        .eq('product_id', prod.id).eq('type', 'in')
        .order('date').order('created_at')

      if (!inMovs?.length) continue

      // Всі OUT рухи (по даті)
      const { data: outMovs } = await qc('stock_movements')
        .select('id, quantity')
        .eq('product_id', prod.id).eq('type', 'out')
        .order('date').order('created_at')

      if (!outMovs?.length) continue

      // FIFO розподіл
      const inQueue = inMovs.map(m => ({ price: parseFloat(m.price) || 0, remaining: parseFloat(m.quantity) || 0 }))

      for (const out of outMovs) {
        let needQty = parseFloat(out.quantity) || 0
        let totalCost = 0, totalQty = 0

        for (const inItem of inQueue) {
          if (needQty <= 0) break
          if (inItem.remaining <= 0) continue
          const take = Math.min(inItem.remaining, needQty)
          totalCost += take * inItem.price
          totalQty += take
          inItem.remaining -= take
          needQty -= take
        }

        const costPrice = totalQty > 0 ? totalCost / totalQty : null
        if (costPrice !== null) {
          await qc('stock_movements')
            .update({ cost_price: costPrice })
            .eq('id', out.id)
          updated++
        }
      }
    } catch (e) {
      console.warn('backfill error:', prod.id, e.message)
      errors++
    }
  }

  return { updated, errors }
}

// ── Складська збірка ──
export async function assembleProduct({ name, resultProductId, quantity, components, date, notes, userId }) {
  // 1. Створити або знайти готовий виріб
  let productId = resultProductId
  if (!productId) {
    const { data: newProd } = await supabase.from('products').insert({
      name, unit: 'шт', product_type: 'goods', status: 'active', created_by: userId,
    }).select('id').single()
    if (!newProd) return { error: 'Не вдалося створити продукт' }
    productId = newProd.id
    // Alias
    const normalized = normalizeName(name)
    if (normalized) {
      await supabase.from('product_aliases').upsert({
        product_id: productId, alias: name.trim(), normalized,
      }, { onConflict: 'normalized', ignoreDuplicates: true })
    }
  }

  // 2. Перевірити залишки та розрахувати FIFO собівартість
  let totalCost = 0
  const enrichedComponents = []
  for (const comp of components) {
    const compQty = comp.qty || comp.quantity || 0
    const needQty = compQty * quantity

    // Перевірити залишок
    const { data: stockData } = await qc('product_stock')
      .select('computed_stock').eq('id', comp.productId).maybeSingle()
    const available = stockData?.computed_stock || 0
    if (available < needQty) {
      return { error: `Недостатньо "${comp.productName || comp.productId}" на складі: потрібно ${needQty}, є ${available}` }
    }

    const costPrice = await getFifoCost(comp.productId, needQty) || comp.costPrice || 0
    const total = needQty * costPrice
    totalCost += total
    enrichedComponents.push({ ...comp, qty: compQty, costPrice, total })
  }

  // 3. Зберегти assembly
  const { data: assembly, error: aErr } = await qc('assemblies').insert(withCompany({
    name, result_product_id: productId, quantity,
    total_cost: totalCost, notes: notes || null,
    assembled_at: date || todayKyiv(),
    created_by: userId,
  })).select('id').single()

  if (aErr || !assembly) return { error: aErr?.message || 'Помилка збереження збірки' }

  // Відкат, якщо будь-який наступний крок не вдався: рухи (за assembly_id), компоненти, сама збірка
  const undo = async (msg) => {
    await qc('stock_movements').delete().eq('assembly_id', assembly.id)
    await supabase.from('assembly_items').delete().eq('assembly_id', assembly.id)
    await qc('assemblies').delete().eq('id', assembly.id)
    return { error: /PERIOD_CLOSED/.test(msg || '') ? String(msg).replace(/^.*PERIOD_CLOSED:\s*/, '') : msg }
  }

  // 4. Зберегти assembly_items
  const { error: iErr } = await supabase.from('assembly_items').insert(
    enrichedComponents.map(c => ({
      assembly_id: assembly.id, product_id: c.productId,
      quantity: (c.qty || c.quantity) * quantity, cost_price: c.costPrice, total: c.total,
    }))
  )
  if (iErr) return undo('Компоненти збірки не збережено: ' + iErr.message)

  // 5. Списати компоненти (OUT)
  for (const c of enrichedComponents) {
    const { error: oErr } = await qc('stock_movements').insert(withCompany({
      product_id: c.productId, type: 'out',
      quantity: (c.qty || c.quantity) * quantity, price: c.costPrice, cost_price: c.costPrice, total: c.total,
      date: date || todayKyiv(),
      description: `Збірка: ${name}`, created_by: userId,
      assembly_id: assembly.id, source: 'assembly',
    }))
    if (oErr) return undo('Не вдалося списати компонент: ' + oErr.message)
  }

  // 6. Оприбуткувати готовий виріб (IN)
  // З міграцією 071 собівартість компонентів фіксує тригер (FIFO-партії) — виріб оприбутковуємо
  // за ФАКТИЧНОЮ собівартістю списаних компонентів (а не попередньою оцінкою)
  {
    const { data: outs, error: rErr } = await qc('stock_movements').select('quantity, cost_price, cost_missing_qty').eq('assembly_id', assembly.id).eq('type', 'out')
    if (!rErr && outs?.length) {
      totalCost = Math.round(outs.reduce((t, m) => t + (Number(m.quantity) || 0) * (Number(m.cost_price) || 0), 0) * 100) / 100
      await qc('assemblies').update({ total_cost: totalCost }).eq('id', assembly.id)
    }
  }
  const unitCost = quantity > 0 ? totalCost / quantity : totalCost
  const { error: inErr } = await qc('stock_movements').insert(withCompany({
    product_id: productId, type: 'in',
    quantity, price: unitCost, cost_price: unitCost, total: totalCost,
    date: date || todayKyiv(),
    description: `Збірка: ${name} (${enrichedComponents.length} компонентів)`,
    created_by: userId,
    assembly_id: assembly.id, source: 'assembly',
  }))
  if (inErr) return undo('Не вдалося оприбуткувати виріб: ' + inErr.message)

  // Оновити buy_price готового виробу
  await supabase.from('products').update({ buy_price: unitCost }).eq('id', productId)

  return { assemblyId: assembly.id, productId, totalCost }
}

// ── Деталі збірки (виріб + компоненти з назвами) ──
export async function getAssembly(id) {
  const { data: a } = await qc('assemblies').select('*, products(name, unit)').eq('id', id).maybeSingle()
  if (!a) return null
  const { data: items } = await supabase.from('assembly_items').select('product_id, quantity, cost_price, total, products(name, unit)').eq('assembly_id', id)
  return { ...a, items: items || [] }
}

// ── Реверс складських рухів збірки ──
// Спочатку пробуємо видалити рухи за assembly_id (нові збірки).
// Якщо їх нема (старі збірки з assembly_id=null) — створюємо компенсуючі рухи
// з assembly_items: компоненти повертаються (IN), виріб знімається (OUT).
async function reverseAssemblyMovements(id) {
  const [{ data: a }, { data: items }] = await Promise.all([
    qc('assemblies').select('quantity, result_product_id, total_cost, name').eq('id', id).maybeSingle(),
    supabase.from('assembly_items').select('product_id, quantity, cost_price, total').eq('assembly_id', id),
  ])
  const { data: deleted, error: dErr } = await qc('stock_movements').delete().eq('assembly_id', id).select('id')
  if (dErr) throw new Error(dErr.message) // напр. закритий період — НЕ переходимо до компенсуючих рухів
  if (deleted && deleted.length) return // рухи були прив'язані — видалили, цього досить

  const today = todayKyiv()
  for (const it of (items || [])) {
    const { error } = await qc('stock_movements').insert(withCompany({
      product_id: it.product_id, type: 'in', quantity: it.quantity, price: it.cost_price, cost_price: it.cost_price, total: it.total,
      date: today, source: 'assembly', description: `Скасування збірки: ${a?.name || ''} — повернення компонента`.slice(0, 200),
    }))
    if (error) throw new Error(error.message)
  }
  if (a?.result_product_id) {
    const unit = a.quantity ? a.total_cost / a.quantity : a.total_cost
    const { error } = await qc('stock_movements').insert(withCompany({
      product_id: a.result_product_id, type: 'out', quantity: a.quantity, price: unit, cost_price: unit, total: a.total_cost,
      date: today, source: 'assembly', description: `Скасування збірки: ${a?.name || ''} — зняття виробу`.slice(0, 200),
    }))
    if (error) throw new Error(error.message)
  }
}

// ── Об'єднати два товари: перенести все з dup у keep, dup — в архів ──
// (напр. поєднати запис-закупівлю і запис-реалізацію одного товару)
export async function mergeProducts(keepId, dupId) {
  if (!keepId || !dupId || keepId === dupId) return { error: 'Оберіть інший товар' }
  const { data: dup } = await supabase.from('products').select('name').eq('id', dupId).maybeSingle()
  if (!dup) return { error: 'Товар для об\'єднання не знайдено' }
  // 075: одна транзакція в базі, без перезапуску розподілу по партіях (собівартість відвантажень не змінюється)
  const { data: rpcRes, error: rpcErr } = await supabase.rpc('merge_products', { p_keep: keepId, p_dup: dupId })
  if (!rpcErr) {
    await supabase.from('product_aliases').upsert({ product_id: keepId, alias: dup.name.trim(), normalized: normalizeName(dup.name) }, { onConflict: 'normalized', ignoreDuplicates: true }).then(() => {}, () => {})
    return { ok: true, moved: rpcRes }
  }
  if (!(rpcErr.code === 'PGRST202' || /merge_products/.test(rpcErr.message || ''))) {
    return { error: /PERIOD_CLOSED/i.test(rpcErr.message || '')
      ? 'Частина рухів цього товару — у ЗАКРИТОМУ періоді. Спершу «Переоткрийте» відповідний місяць у Закритті періоду, потім об\'єднайте знову.'
      : rpcErr.message }
  }
  // до міграції 075 — покроково
  // Перенести рухи складу. Може впасти, якщо хоч один рух — у ЗАКРИТОМУ періоді (тригер guard_period).
  // Раніше помилку ковтали → частина рухів (напр. прихід) не переносилась, а товар усе одно архівувався.
  // Тепер: якщо не вдалось — НЕ архівуємо дубль (щоб не втратити рухи) і показуємо зрозумілу причину.
  const mvRes = await qc('stock_movements').update({ product_id: keepId }).eq('product_id', dupId).select('id')
  if (mvRes.error) {
    const msg = /PERIOD_CLOSED/i.test(mvRes.error.message)
      ? 'Частина рухів цього товару — у ЗАКРИТОМУ періоді. Спершу «Переоткрийте» відповідний місяць у Закритті періоду, потім об\'єднайте знову.'
      : `Не вдалося перенести рухи складу: ${mvRes.error.message}`
    return { error: msg }
  }
  for (const t of ['order_items', 'transaction_items', 'assembly_items']) await supabase.from(t).update({ product_id: keepId }).eq('product_id', dupId).then(() => {}, () => {})
  await qc('assemblies').update({ result_product_id: keepId }).eq('result_product_id', dupId).then(() => {}, () => {})
  await supabase.from('product_aliases').update({ product_id: keepId }).eq('product_id', dupId).then(() => {}, () => {})
  await supabase.from('product_aliases').upsert({ product_id: keepId, alias: dup.name.trim(), normalized: normalizeName(dup.name) }, { onConflict: 'normalized', ignoreDuplicates: true }).then(() => {}, () => {})
  const { error } = await supabase.from('products').update({ status: 'archived' }).eq('id', dupId)
  return error ? { error: error.message } : { ok: true }
}

// ── Видалити збірку (реверс рухів: компоненти повертаються, виріб знімається) ──
// Одна транзакція (RPC delete_assembly): при помилці не змінюється нічого → повторне видалення безпечне.
// До міграції 070 — покроково з перевіркою помилок.
export async function deleteAssembly(id) {
  const clean = (m) => /PERIOD_CLOSED/.test(m || '') ? String(m).replace(/^.*PERIOD_CLOSED:\s*/, '') : m
  const { error } = await supabase.rpc('delete_assembly', { p_id: id })
  if (!error) return { error: null }
  if (!(error.code === 'PGRST202' || /delete_assembly/.test(error.message || ''))) return { error: clean(error.message) }
  try { await reverseAssemblyMovements(id) } catch (e) { return { error: clean(e.message) } }
  const { error: iErr } = await supabase.from('assembly_items').delete().eq('assembly_id', id)
  if (iErr) return { error: iErr.message }
  const { error: aErr } = await qc('assemblies').delete().eq('id', id)
  return { error: aErr?.message || null }
}

// ── Редагувати збірку = реверс + перезбірка (з перевіркою залишків) ──
export async function editAssembly(id, { name, quantity, components, date, notes, userId }) {
  const { data: old } = await qc('assemblies').select('result_product_id').eq('id', id).maybeSingle()
  if (!old) return { error: 'Збірку не знайдено' }
  const { data: oldItems } = await supabase.from('assembly_items').select('product_id, quantity').eq('assembly_id', id)
  const oldConsumed = {}; (oldItems || []).forEach(i => { oldConsumed[i.product_id] = (oldConsumed[i.product_id] || 0) + Number(i.quantity) })

  // Перевірка залишків з урахуванням повернення старих компонентів
  for (const comp of components) {
    const need = (Number(comp.qty) || 0) * (Number(quantity) || 0)
    const { data: sd } = await qc('product_stock').select('computed_stock').eq('id', comp.productId).maybeSingle()
    const avail = (Number(sd?.computed_stock) || 0) + (oldConsumed[comp.productId] || 0)
    if (avail < need) return { error: `Недостатньо "${comp.productName || comp.productId}": потрібно ${need}, буде доступно ${avail}` }
  }

  // Реверс + видалення старої збірки (атомарно); якщо не вдалось — стара збірка лишається як була
  const del = await deleteAssembly(id)
  if (del.error) return { error: 'Не вдалося змінити збірку: ' + del.error }

  // Перезбірка на той самий виріб
  const res = await assembleProduct({ resultProductId: old.result_product_id, name, quantity, components, date, notes, userId })
  if (res?.error) return { error: 'Стару збірку скасовано (компоненти повернуто на склад), але нову не створено: ' + res.error + '. Створіть збірку заново.' }
  return { ok: true, assemblyId: res.assemblyId }
}

// ── Обробити всі позиції документа: resolve + movement ──
export async function processDocumentItems(savedItems, {
  docType, docRole, bankTransactionId, date, userId
}) {
  const movementType = getMovementType(docType, docRole)
  let processed = 0, created = 0, errors = []

  for (const item of savedItems) {
    if (!item.name || !item.quantity) continue
    const qty = parseFloat(item.quantity) || 0
    if (qty <= 0) continue

    try {
      // Якщо позначено як послуга — пропустити
      if (item._action === 'service') {
        processed++
        continue
      }

      // 1. Знайти або створити продукт
      let result
      if (item._matchedProductId) {
        // Підтверджений продукт з UI
        result = { productId: item._matchedProductId, isNew: false }
        // Додати alias для цієї назви
        const normalized = normalizeName(item.name)
        if (normalized) {
          await supabase.from('product_aliases').upsert({
            product_id: item._matchedProductId, alias: item.name.trim(), normalized,
          }, { onConflict: 'normalized', ignoreDuplicates: true })
        }
      } else {
        result = await resolveProduct(item.name, item.unit, movementType === 'in' ? item.unit_price : null, userId, item.sku || null) // лише закупівельна ціна
      }
      if (!result) {
        errors.push(`Не вдалося створити продукт: ${item.name}`)
        continue
      }

      // 2. Привʼязати item до продукту
      if (item.id) {
        await supabase.from('transaction_items')
          .update({ product_id: result.productId })
          .eq('id', item.id)
      }

      // 3. Перевірити product_type — послуги/ліцензії не потребують складського руху
      const { data: prodInfo } = await supabase.from('products')
        .select('product_type').eq('id', result.productId).maybeSingle()
      if (prodInfo?.product_type === 'service' || prodInfo?.product_type === 'expense') {
        processed++
        if (result.isNew) created++
        continue // пропустити stock_movement
      }

      // 4. Створити складський рух (батч — стійкий: помилка одного не валить увесь імпорт)
      try {
        await createStockMovement({
          productId: result.productId,
          type: movementType,
          quantity: qty,
          price: item.unit_price || null,
          total: item.amount || null,
          bankTransactionId,
          transactionItemId: item.id || null,
          date,
          description: item.name,
          userId,
        })
      } catch (e) {
        console.warn('Stock movement (batch) error:', e.message)
      }

      processed++
      if (result.isNew) created++
    } catch (e) {
      console.warn('processDocumentItems error:', item.name, e.message)
      errors.push(`${item.name}: ${e.message}`)
    }
  }

  return { processed, created, errors }
}

// ── Міграція: заповнити aliases для існуючих продуктів ──
export async function migrateProductAliases() {
  const { data: products } = await supabase
    .from('products')
    .select('id, name')
    .eq('status', 'active')

  let added = 0, skipped = 0
  for (const p of (products || [])) {
    if (!p.name) continue
    const normalized = normalizeName(p.name)
    if (!normalized) continue

    const { error } = await supabase.from('product_aliases').upsert({
      product_id: p.id,
      alias: p.name.trim(),
      normalized,
    }, { onConflict: 'normalized', ignoreDuplicates: true })

    if (error) skipped++
    else added++
  }
  return { added, skipped, total: (products || []).length }
}

// ── Перерахувати FIFO cost prices для одного продукту ──
export async function recalcFifoForProduct(productId) {
  const { data: inMovs } = await qc('stock_movements')
    .select('id, quantity, price').eq('product_id', productId).eq('type', 'in')
    .order('date').order('created_at')
  if (!inMovs?.length) return
  const { data: outMovs } = await qc('stock_movements')
    .select('id, quantity').eq('product_id', productId).eq('type', 'out')
    .order('date').order('created_at')
  if (!outMovs?.length) return

  const inQueue = inMovs.map(m => ({ price: parseFloat(m.price) || 0, remaining: parseFloat(m.quantity) || 0 }))
  for (const out of outMovs) {
    let needQty = parseFloat(out.quantity) || 0
    let totalCost = 0, totalQty = 0
    for (const inItem of inQueue) {
      if (needQty <= 0) break
      if (inItem.remaining <= 0) continue
      const take = Math.min(inItem.remaining, needQty)
      totalCost += take * inItem.price
      totalQty += take
      inItem.remaining -= take
      needQty -= take
    }
    const costPrice = totalQty > 0 ? Math.round(totalCost / totalQty * 100) / 100 : null
    if (costPrice !== null) {
      await qc('stock_movements').update({ cost_price: costPrice }).eq('id', out.id)
    }
  }
}

// ── Обʼєднати дублікати продуктів по нормалізованій назві (з fuzzy) ──
export async function mergeProductDuplicates() {
  const { data: products } = await supabase
    .from('products')
    .select('id, name, buy_price, sell_price, category, created_at')
    .eq('status', 'active')
    .order('created_at')

  // Групувати по нормалізованій назві + fuzzy
  const groups = {}
  const groupKeys = [] // для fuzzy match
  ;(products || []).forEach(p => {
    const key = normalizeName(p.name)
    if (!key) return

    // Точний збіг
    if (groups[key]) {
      groups[key].push(p)
      return
    }

    // Fuzzy збіг з існуючою групою
    const matchKey = groupKeys.find(k => fuzzyMatch(key, k))
    if (matchKey) {
      groups[matchKey].push(p)
      return
    }

    // Нова група
    groups[key] = [p]
    groupKeys.push(key)
  })

  let merged = 0, removedMovements = 0

  for (const [, group] of Object.entries(groups)) {
    if (group.length <= 1) continue
    const keep = group[0]
    const duplicates = group.slice(1)

    for (const dup of duplicates) {
      // Перенести stock_movements
      await qc('stock_movements').update({ product_id: keep.id }).eq('product_id', dup.id)
      // Перенести transaction_items
      await supabase.from('transaction_items').update({ product_id: keep.id }).eq('product_id', dup.id)
      // Перенести aliases
      await supabase.from('product_aliases').update({ product_id: keep.id }).eq('product_id', dup.id)
      // Архівувати дублікат
      await supabase.from('products').update({ status: 'archived' }).eq('id', dup.id)
      merged++
    }

    // Оновити keep з кращими даними
    const upd = {}
    if (!keep.buy_price) { const bp = group.find(p => p.buy_price); if (bp) upd.buy_price = bp.buy_price }
    if (!keep.sell_price) { const sp = group.find(p => p.sell_price); if (sp) upd.sell_price = sp.sell_price }
    if (!keep.category) { const ct = group.find(p => p.category); if (ct) upd.category = ct.category }
    if (Object.keys(upd).length > 0) await supabase.from('products').update(upd).eq('id', keep.id)

    // Перерахувати FIFO cost prices для об'єднаного продукту
    await recalcFifoForProduct(keep.id)
  }

  // Видалити дубльовані stock_movements (по transaction_item_id)
  const { data: allMovs } = await qc('stock_movements')
    .select('id, transaction_item_id').order('id')
  const seen = new Map()
  const toDelete = []
  ;(allMovs || []).forEach(m => {
    if (!m.transaction_item_id) return
    if (seen.has(m.transaction_item_id)) toDelete.push(m.id)
    else seen.set(m.transaction_item_id, m.id)
  })
  for (let i = 0; i < toDelete.length; i += 50) {
    const chunk = toDelete.slice(i, i + 50)
    await qc('stock_movements').delete().in('id', chunk)
    removedMovements += chunk.length
  }

  return { merged, removedMovements }
}
