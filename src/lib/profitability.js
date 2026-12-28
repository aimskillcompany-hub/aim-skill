// Звіт «Прибутковість реалізації»: по кожній видатковій і товару — закупка(FIFO)→реалізація→
// прибуток→агентські→чистий. Усі суми БЕЗ ПДВ (окрім «ПДВ до сплати»).
// Рішення власника: собівартість FIFO; неплатник-постачальник → повний ПДВ з реалізації;
// послуги (закупка 0) → прибуток = вся сума; один агент на накладну.
import { qc, setReportScope, runExclusive } from './companyScope'
import { fetchAll, fetchAllIn } from './fetchAll'
import { clearCompanyCache } from './companyConfig'
import { supabase } from './supabase'
import { loadDocPayments } from './debts'
import { PROFIT_TAX } from './orderPlan'

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100
const VAT = 0.20

// Агентські — від ЧИСТОГО прибутку: після ПДВ (суми вже без ПДВ) і податку на прибуток 18%
// (рішення власника 05.11.2026; те саме правило, що в картці замовлення — orderPlan.computeOrderPlan).
// Податок — лише для юрособи-платника ПДВ (загальна система), ФОП — 0. Збиток → податок і агентські 0.
export function agentCalc(profit, percent, taxOn = true) {
  const p = Number(profit) || 0
  const tax = taxOn && p > 0 ? r2(p * PROFIT_TAX) : 0
  const base = r2(p - tax)
  const commission = p > 0 ? r2(base * (Number(percent) || 0) / 100) : 0
  return { tax, base, commission, net: r2(p - tax - commission) }
}

export async function loadAgents(docIds) {
  if (!docIds.length) return {}
  const map = {}
  for (let i = 0; i < docIds.length; i += 200) {
    const part = docIds.slice(i, i + 200)
    let { data, error } = await supabase.from('agent_commissions').select('document_id, agent_name, percent, paid, paid_at').in('document_id', part)
    if (error && /paid/.test(error.message || '')) ({ data } = await supabase.from('agent_commissions').select('document_id, agent_name, percent').in('document_id', part)) // до міграції 109
    ;(data || []).forEach(a => map[a.document_id] = a)
  }
  return map
}

// % агентських із замовлень (orders.agent_commission_pct — частка: 0.35 = 35%) → { orderId: { percent (у %), number } }
export async function loadOrderAgentPct(orderIds) {
  const map = {}
  for (let i = 0; i < orderIds.length; i += 200) {
    const { data } = await supabase.from('orders').select('id, order_number, agent_commission_pct, commission_paid').in('id', orderIds.slice(i, i + 200))
    ;(data || []).forEach(o => { map[o.id] = { percent: r2((Number(o.agent_commission_pct) || 0) * 100), number: o.order_number, paid: !!o.commission_paid } })
  }
  return map
}

// % агентських накладної, прив'язаної до замовлення, — це % самого замовлення (рішення власника 05.11.2026):
// змінюється всюди (картка, прогноз, план оплат, звіт інвестору, інші накладні замовлення).
export async function saveOrderAgentPct(orderId, percent) {
  const { error } = await supabase.from('orders').update({ agent_commission_pct: Math.max(0, Number(percent) || 0) / 100 }).eq('id', orderId)
  if (error) throw error
}

// «Агентські сплачено»: накладна із замовленням — відмітка замовлення (orders.commission_paid, як у списку замовлень);
// без замовлення — agent_commissions.paid (міграція 109).
export async function setAgentPaid(inv, paid) {
  if (inv.orderId) {
    const { error } = await supabase.from('orders').update({ commission_paid: paid }).eq('id', inv.orderId)
    if (error) throw error
    return
  }
  const { error } = await supabase.from('agent_commissions').upsert({
    document_id: inv.id, agent_name: inv.agentName || null, percent: Number(inv.percent) || 0,
    paid, paid_at: paid ? new Date().toISOString().slice(0, 10) : null, updated_at: new Date().toISOString(),
  }, { onConflict: 'document_id' })
  if (error) throw new Error(/paid/.test(error.message || '') ? 'Потрібна міграція 109 (агентські сплачено)' : error.message)
}

export async function saveAgent(documentId, { agentName, percent, userId }) {
  const { error } = await supabase.from('agent_commissions').upsert({
    document_id: documentId, agent_name: agentName || null, percent: Number(percent) || 0,
    created_by: userId || null, updated_at: new Date().toISOString(),
  }, { onConflict: 'document_id' })
  if (error) throw error
}

export async function computeProfitability(companyId, companyIsVat, from, to) {
  const run = async () => {
    try {
      setReportScope(companyId); clearCompanyCache()

      // видаткові + наші акти наданих послуг (вихідні: doc_role outgoing або напрям «нам винні»)
      const docs = (await fetchAll(() => qc('documents')
        .select('id, type, doc_role, direction, doc_number, doc_date, contractor_id, order_id, amount, vat_amount')
        .in('type', ['waybill', 'serviceAct']).gte('doc_date', from).lte('doc_date', to)))
        .filter(d => d.type === 'waybill' || isOutgoingAct(d))
        .sort((a, b) => (a.doc_date || '').localeCompare(b.doc_date || '') || String(a.doc_number || '').localeCompare(String(b.doc_number || '')))
      if (!docs?.length) return { invoices: [], totals: emptyTotals() }

      const docIds = docs.map(d => d.id)
      // контрагенти
      const cids = [...new Set(docs.map(d => d.contractor_id).filter(Boolean))]
      const cName = {}
      for (let i = 0; i < cids.length; i += 100) {
        const { data } = await supabase.from('contractors').select('id, name').in('id', cids.slice(i, i + 100))
        ;(data || []).forEach(c => cName[c.id] = c.name)
      }
      // агенти
      const agents = await loadAgents(docIds)
      // немає ручного % на накладній → беремо % агентських із замовлення накладної
      const orderAgent = await loadOrderAgentPct([...new Set(docs.map(d => d.order_id).filter(Boolean))])
      // оплати клієнта, прив'язані до накладної (те саме правило, що «Дебіторка»)
      const payByDoc = {}
      ;(await loadDocPayments(docIds)).forEach(x => {
        const p = (payByDoc[x.document_id] ||= { sum: 0, last: null })
        p.sum += x.amount; if (x.date && (!p.last || x.date > p.last)) p.last = x.date
      })
      // OUT-рухи всіх цих видаткових
      const moves = await fetchAllIn(() => qc('stock_movements')
          .select('id, document_id, product_id, quantity, price, cost_price, created_at').eq('type', 'out'), 'document_id', docIds)
      const prodIds = [...new Set(moves.map(m => m.product_id).filter(Boolean))]
      const pInfo = {}
      for (let i = 0; i < prodIds.length; i += 100) {
        const { data } = await supabase.from('products').select('id, name, unit, buy_price').in('id', prodIds.slice(i, i + 100))
        ;(data || []).forEach(p => pInfo[p.id] = p)
      }
      // чи є вхідний ПДВ по товару (куплено в платника ПДВ) — для «ПДВ до сплати»
      const hasInputVat = await computeInputVat(prodIds)
      // частка собівартості кожного продажу, що прийшла від платника ПДВ (по партіях FIFO)
      const vatShare = await computeVatShareByOut(moves.map(m => m.id))

      const movesByDoc = {}
      moves.forEach(m => { (movesByDoc[m.document_id] ||= []).push(m) })
      // собівартість актів без складських рухів — вхідні акти підрядників того ж замовлення
      const actCost = await loadActCosts(docs.filter(d => d.type === 'serviceAct' && !movesByDoc[d.id]?.length), companyIsVat)

      const invoices = docs.map(d => {
        const isAct = d.type === 'serviceAct'
        const ac = isAct && !movesByDoc[d.id]?.length ? actCost[d.id] : null
        const items = ac ? [ac.item] : (movesByDoc[d.id] || []).map(m => {
          const qty = Number(m.quantity) || 0
          const sellUnit = r2(Number(m.price) || 0)
          // FIFO-собівартість руху; якщо не записана — фолбек на ціну закупки з картки товару (нетто)
          const buyUnit = r2(Number(m.cost_price) > 0 ? Number(m.cost_price) : (Number(pInfo[m.product_id]?.buy_price) || 0))
          const sellSum = r2(qty * sellUnit)
          const buySum = r2(qty * buyUnit)
          const profit = r2(sellSum - buySum)
          const outVat = companyIsVat ? r2(sellSum * VAT) : 0
          // податковий кредит — лише з партій, куплених у платника ПДВ (ФОП-неплатник ПДВ кредиту не дає);
          // якщо партії не розподілені (немає прихідної) — як раніше, за ознакою товару
          const share = vatShare[m.id] ?? (hasInputVat[m.product_id] ? 1 : 0)
          const inVat = companyIsVat ? r2(buySum * share * VAT) : 0
          const vatToPay = r2(outVat - inVat)
          return {
            productId: m.product_id, name: pInfo[m.product_id]?.name || '—', unit: pInfo[m.product_id]?.unit || 'шт',
            qty, buyUnit, buySum, sellUnit, sellSum, vatToPay, profit,
            margin: sellSum > 0 ? profit / sellSum : null,
          }
        }).sort((a, b) => a.name.localeCompare(b.name))

        // Операція, звільнена від ПДВ (напр. ПРООН): ПДВ у документі 0 → ПДВ з продажу 0, а податковий кредит
        // від закупівлі лишається (рішення власника 16.11.2026: купив 100 з ПДВ = 80 + 20 кредиту, продав 120 без ПДВ →
        // прибуток 40, ПДВ до сплати −20). Тобто «ПДВ до сплати» = −вхідний ПДВ.
        const docVatFree = companyIsVat && Number(d.amount) > 0 && Math.abs(Number(d.vat_amount) || 0) < 0.005
        if (docVatFree) items.forEach(x => { x.vatToPay = r2(x.vatToPay - x.sellSum * VAT) })
        const sellSum = r2(items.reduce((s, x) => s + x.sellSum, 0))
        const buySum = r2(items.reduce((s, x) => s + x.buySum, 0))
        const profit = r2(items.reduce((s, x) => s + x.profit, 0))
        const vatToPay = r2(items.reduce((s, x) => s + x.vatToPay, 0))
        const ag = agents[d.id]
        // накладна із замовленням: % замовлення — головний; ручний % накладної лише якщо в замовленні не вказано
        const ord = d.order_id ? orderAgent[d.order_id] : null
        const fromOrder = ord && (ord.percent > 0 || !ag) ? ord : null
        const percent = fromOrder ? fromOrder.percent : ag ? Number(ag.percent) || 0 : 0
        const { tax, commission, net } = agentCalc(profit, percent, companyIsVat)
        return {
          id: d.id, companyId, kind: isAct ? 'act' : 'waybill', costSource: ac ? ac.source : null,
          doc_number: d.doc_number || '(без №)', doc_date: d.doc_date,
          client: cName[d.contractor_id] || 'Без контрагента', contractorId: d.contractor_id || null,
          items, sellSum, buySum, profit, vatToPay, vatFree: docVatFree,
          margin: sellSum > 0 ? profit / sellSum : null,
          agentName: ag?.agent_name || '', percent, tax, taxOn: !!companyIsVat, commission, net,
          pctSource: fromOrder ? 'order' : ag ? 'manual' : null, orderId: d.order_id || null, orderNumber: ord?.number || null,
          agentPaid: d.order_id && ord ? ord.paid : !!ag?.paid,
          clientPay: payStatus(Math.abs(Number(d.amount) || 0), payByDoc[d.id]),
        }
      })

      return { invoices, totals: computeTotals(invoices) }
    } finally {
      setReportScope(null); clearCompanyCache()
    }
  }
  return runExclusive(run)
}

const isOutgoingAct = (d) => d.type === 'serviceAct' && (d.doc_role === 'outgoing' || (!d.doc_role && d.direction === 'receivable'))
const isIncomingAct = (d) => d.type === 'serviceAct' && (d.doc_role === 'incoming' || (!d.doc_role && d.direction === 'payable'))
const netOf = (d) => r2(Math.abs(Number(d.amount) || 0) - Math.abs(Number(d.vat_amount) || 0))

// Акт наданих послуг без складу: продаж = сума акту без ПДВ; собівартість = вхідні акти підрядників
// того ж замовлення (без ПДВ), розподілені між нашими актами замовлення пропорційно продажу.
// Прихідні накладні сюди не беремо — товар іде через склад (FIFO у видаткових). Немає замовлення / вхідних актів → 0.
async function loadActCosts(acts, companyIsVat) {
  const res = {}
  if (!acts.length) return res
  const orderIds = [...new Set(acts.map(a => a.order_id).filter(Boolean))]
  const costByOrder = {}, ourByOrder = {}
  if (orderIds.length) {
    const od = await fetchAllIn(() => qc('documents').select('id, type, doc_role, direction, order_id, amount, vat_amount').eq('type', 'serviceAct'), 'order_id', orderIds)
    od.forEach(x => {
      if (isIncomingAct(x)) { const c = (costByOrder[x.order_id] ||= { net: 0, vat: 0, n: 0 }); c.net += netOf(x); c.vat += Math.abs(Number(x.vat_amount) || 0); c.n++ }
      else if (isOutgoingAct(x)) ourByOrder[x.order_id] = (ourByOrder[x.order_id] || 0) + netOf(x)
    })
  }
  acts.forEach(a => {
    const sell = netOf(a)
    const c = a.order_id ? costByOrder[a.order_id] : null
    const share = c && ourByOrder[a.order_id] > 0 ? sell / ourByOrder[a.order_id] : 0
    const buy = c ? r2(c.net * share) : 0
    const outVat = companyIsVat ? Math.abs(Number(a.vat_amount) || 0) : 0
    const inVat = companyIsVat && c ? r2(c.vat * share) : 0
    const profit = r2(sell - buy)
    res[a.id] = {
      source: c ? `вхідні акти замовлення (${c.n})` : null,
      item: { productId: null, name: 'Послуги за актом', unit: 'посл.', qty: 1, buyUnit: buy, buySum: buy, sellUnit: sell, sellSum: sell,
        vatToPay: r2(outVat - inVat), profit, margin: sell > 0 ? profit / sell : null },
    }
  })
  return res
}

// Чи має товар вхідний ПДВ (куплений у платника ПДВ): прихідна з vat_amount>0
// По кожному OUT-руху: частка (0..1) його FIFO-собівартості з прихідних із ПДВ. Партія-збірка розкривається
// на компоненти (їхні прихідні). OUT без розподілу партій — немає в результаті (фолбек на ознаку товару).
export async function computeVatShareByOut(outIds) {
  const res = {}
  if (!outIds.length) return res
  const allocs = await fetchAllIn(() => qc('stock_allocations').select('out_movement_id, in_movement_id, qty, unit_cost'), 'out_movement_id', outIds)
  if (!allocs.length) return res
  const inIds = [...new Set(allocs.map(a => a.in_movement_id))]
  const ins = await fetchAllIn(() => qc('stock_movements').select('id, document_id, assembly_id'), 'id', inIds)
  const inById = Object.fromEntries(ins.map(m => [m.id, m]))
  // збірки: частка ПДВ-собівартості компонентів
  const asmIds = [...new Set(ins.map(m => m.assembly_id).filter(Boolean))]
  const asmShare = {}
  if (asmIds.length) {
    const compOuts = await fetchAllIn(() => qc('stock_movements').select('id, assembly_id').eq('type', 'out'), 'assembly_id', asmIds)
    const compShare = await computeVatShareByOut(compOuts.map(m => m.id))
    const compAllocs = await fetchAllIn(() => qc('stock_allocations').select('out_movement_id, qty, unit_cost'), 'out_movement_id', compOuts.map(m => m.id))
    const costByOut = {}
    compAllocs.forEach(a => { costByOut[a.out_movement_id] = (costByOut[a.out_movement_id] || 0) + (Number(a.qty) || 0) * (Number(a.unit_cost) || 0) })
    const acc = {}
    compOuts.forEach(o => { const c = costByOut[o.id] || 0; const x = (acc[o.assembly_id] ||= { all: 0, vat: 0 }); x.all += c; x.vat += c * (compShare[o.id] || 0) })
    Object.entries(acc).forEach(([id, x]) => { asmShare[id] = x.all > 0 ? x.vat / x.all : 0 })
  }
  const docIds = [...new Set(ins.map(m => m.document_id).filter(Boolean))]
  const docs = docIds.length ? await fetchAllIn(() => qc('documents').select('id, vat_amount'), 'id', docIds) : []
  const vatDoc = Object.fromEntries(docs.map(d => [d.id, (Number(d.vat_amount) || 0) > 0.5]))
  const acc = {}
  allocs.forEach(a => {
    const m = inById[a.in_movement_id]
    const cost = (Number(a.qty) || 0) * (Number(a.unit_cost) || 0)
    const sh = m?.assembly_id ? (asmShare[m.assembly_id] || 0) : (m?.document_id && vatDoc[m.document_id] ? 1 : 0)
    const x = (acc[a.out_movement_id] ||= { all: 0, vat: 0 }); x.all += cost; x.vat += cost * sh
  })
  Object.entries(acc).forEach(([id, x]) => { if (x.all > 0) res[id] = x.vat / x.all })
  return res
}

async function computeInputVat(prodIds) {
  const res = {}
  if (!prodIds.length) return res
  // IN-рухи з документами
  const docByProd = {}
  for (let i = 0; i < prodIds.length; i += 100) {
    const { data } = await qc('stock_movements').select('product_id, document_id').eq('type', 'in').not('document_id', 'is', null).in('product_id', prodIds.slice(i, i + 100))
    ;(data || []).forEach(m => { (docByProd[m.product_id] ||= new Set()).add(m.document_id) })
  }
  const allDocIds = [...new Set(Object.values(docByProd).flatMap(s => [...s]))]
  const vatByDoc = {}
  for (let i = 0; i < allDocIds.length; i += 100) {
    const { data } = await qc('documents').select('id, vat_amount').in('id', allDocIds.slice(i, i + 100))
    ;(data || []).forEach(d => vatByDoc[d.id] = Number(d.vat_amount) || 0)
  }
  prodIds.forEach(pid => {
    const set = docByProd[pid]
    res[pid] = set ? [...set].some(did => (vatByDoc[did] || 0) > 0.5) : false
  })
  return res
}

// стан оплати клієнтом: paid (залишок ≤ 0,5 грн) | partial | none; сума з ПДВ, як у документі
export function payStatus(amount, p) {
  const paid = r2(p?.sum || 0)
  const rest = r2(amount - paid)
  return { amount: r2(amount), paid, rest: rest > 0 ? rest : 0, last: p?.last || null, state: amount > 0 && rest <= 0.5 ? 'paid' : paid > 0.5 ? 'partial' : 'none' }
}

function emptyTotals() { return { count: 0, sellSum: 0, profit: 0, vatToPay: 0, commission: 0, tax: 0, net: 0, margin: null, lossCount: 0, lossSum: 0, agentDue: 0, unpaidCount: 0, unpaidSum: 0 } }
export function computeTotals(invoices) {
  const t = emptyTotals()
  t.count = invoices.length
  invoices.forEach(v => {
    t.sellSum = r2(t.sellSum + v.sellSum); t.profit = r2(t.profit + v.profit)
    t.vatToPay = r2(t.vatToPay + v.vatToPay); t.commission = r2(t.commission + v.commission); t.tax = r2(t.tax + (v.tax || 0)); t.net = r2(t.net + v.net)
    if (v.profit < 0) { t.lossCount++; t.lossSum = r2(t.lossSum + v.profit) }
    if (v.commission > 0 && !v.agentPaid) t.agentDue = r2(t.agentDue + v.commission)
    if (v.clientPay && v.clientPay.state !== 'paid') { t.unpaidCount++; t.unpaidSum = r2(t.unpaidSum + v.clientPay.rest) }
  })
  t.margin = t.sellSum > 0 ? t.profit / t.sellSum : null
  return t
}
