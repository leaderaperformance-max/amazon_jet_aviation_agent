import { describe, it, expect, vi, beforeEach } from 'vitest'

const { state, getAdminMock } = vi.hoisted(() => {
  const state = { rows: [] as unknown[], error: null as null | { message: string }, deleted: [] as string[] }
  const getAdminMock = vi.fn(() => ({
    from: () => ({
      upsert: vi.fn().mockResolvedValue({ error: state.error }),
      select: () => ({ eq: () => ({ limit: async () => ({ data: state.rows, error: state.error }) }) }),
      delete: () => ({ eq: async (_c: string, v: string) => { state.deleted.push(v); return { error: null } } }),
    }),
  }))
  return { state, getAdminMock }
})
vi.mock('@/lib/supabase/admin', () => ({ getAdminClient: getAdminMock }))

import { isAIDisabled, clearAIDisabled, disableAI } from '@/lib/ia-disable'

beforeEach(() => { state.rows = []; state.error = null; state.deleted = [] })

describe('desligamento explícito da IA numa conversa', () => {
  it('sem linha → IA ligada', async () => {
    expect(await isAIDisabled('5584991618585@s.whatsapp.net')).toBe(false)
  })

  it('com linha → IA desligada', async () => {
    state.rows = [{ session_id: '5584991618585@s.whatsapp.net' }]
    expect(await isAIDisabled('5584991618585@s.whatsapp.net')).toBe(true)
  })

  it('banco fora do ar → trata como DESLIGADA (nunca fala por engano)', async () => {
    state.error = { message: 'boom' }
    expect(await isAIDisabled('x@s.whatsapp.net')).toBe(true)
  })

  it('religar apaga a linha', async () => {
    await clearAIDisabled('5584991618585@s.whatsapp.net')
    expect(state.deleted).toEqual(['5584991618585@s.whatsapp.net'])
  })

  it('desligar com banco fora do ar falha alto (não finge que desligou)', async () => {
    state.error = { message: 'boom' }
    await expect(disableAI({ sessionId: 'x@s.whatsapp.net' })).rejects.toThrow(/desligar IA/)
  })
})
