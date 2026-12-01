import { describe, it, expect, vi } from 'vitest'
vi.mock('./supabase', () => ({ supabase: {} }))
vi.mock('./companyScope', () => ({ qc: () => ({}) }))
vi.mock('./stockService', () => ({}))
vi.mock('./docgen', () => ({ getDocType: () => ({ direction: 'incoming' }) }))
import { netPriceFactor } from './docStock'
describe('netPriceFactor', () => {
  it('ціна з ПДВ → без ПДВ (Авідес: 20 × 23 995 = 479 900, ПДВ 79 983,33)', () => {
    const k = netPriceFactor([{ quantity: 20, unitPrice: 23995 }], { amount: 479900, vatAmount: 79983.33 })
    expect(Math.round(23995 * k * 100) / 100).toBe(19995.83)
  })
  it('ціна вже без ПДВ — не чіпаємо', () => {
    expect(netPriceFactor([{ quantity: 6, unitPrice: 33592.05 }], { amount: 241862.76, vatAmount: 40310.46 })).toBe(1)
  })
  it('неплатник ПДВ або без ПДВ — не чіпаємо', () => {
    expect(netPriceFactor([{ quantity: 38, unitPrice: 999 }], { amount: 37962, vatAmount: 0 })).toBe(1)
    expect(netPriceFactor([{ quantity: 20, unitPrice: 23995 }], { amount: 479900, vatAmount: 79983.33, isVatPayer: false })).toBe(1)
  })
})
