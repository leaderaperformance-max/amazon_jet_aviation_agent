import { getAdminClient } from '@/lib/supabase/admin'

export const DISABLED_TABLE = 'ia_desligada'

/**
 * Desligamento explícito da IA numa conversa, válido até alguém religar.
 *
 * Tirar a etiqueta `atendimento_ia` sozinho não basta: o resgate automático de 15 min
 * (lib/sla-takeover.ts) devolve a etiqueta e faz a IA responder. Quando o desligamento
 * foi uma decisão humana, isso atropela o atendimento — foi o caso PAULO RICARDO em
 * 27/10/2026, depois do loop de recibos da ponte.
 *
 * Religar: a etiqueta `atendimento_ia` voltar (um humano religou) ou a nota privada "#ia".
 */
export async function disableAI(p: {
  sessionId: string
  conversationId?: number | null
  by?: string | null
  reason?: string | null
}): Promise<void> {
  const { error } = await getAdminClient().from(DISABLED_TABLE).upsert({
    session_id: p.sessionId,
    desligada_em: new Date().toISOString(),
    desligada_por: p.by ?? null,
    motivo: p.reason ?? null,
    conversation_id: p.conversationId ?? null,
  }, { onConflict: 'session_id' })
  if (error) throw new Error(`desligar IA falhou: ${error.message}`)
}

/** Fail-closed: se o banco erra, trata como DESLIGADA — nunca falar por engano. */
export async function isAIDisabled(sessionId: string): Promise<boolean> {
  const { data, error } = await getAdminClient()
    .from(DISABLED_TABLE).select('session_id').eq('session_id', sessionId).limit(1)
  if (error) {
    console.warn(`[ia-disable] leitura falhou (tratando como desligada):`, error.message)
    return true
  }
  return (data?.length ?? 0) > 0
}

/** Religou: a etiqueta voltou ou veio "#ia". Nunca derruba o fluxo. */
export async function clearAIDisabled(sessionId: string): Promise<void> {
  const { error } = await getAdminClient().from(DISABLED_TABLE).delete().eq('session_id', sessionId)
  if (error) console.warn(`[ia-disable] religar falhou (não fatal):`, error.message)
}
