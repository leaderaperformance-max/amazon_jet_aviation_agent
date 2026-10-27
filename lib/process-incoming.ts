import { tool } from 'ai'
import { z } from 'zod'
import { runAgent } from '@/lib/agent'
import { sendMessage } from '@/lib/quepasa'
import { sendChatwootReply } from '@/lib/chatwoot-send'
import { loadOpenAIConfig } from '@/lib/inboxes'
import { upsertContact, updateContactLabels } from '@/lib/contacts'
import { saveMessage, recentUserMessageExists } from '@/lib/memory'
import { addLabel, removeLabel } from '@/lib/tags'
import { getAdminClient } from '@/lib/supabase/admin'
import { BUSINESS_LABELS, SYSTEM_LABEL } from '@/lib/types'
import { validatePartNumber, extractPartNumbersFromText, isLikelyDescription } from '@/lib/part-number'
import { createLead } from '@/lib/leads'
import { createPartsSheet } from '@/lib/google/sheets'
import { drainPending } from '@/lib/debounce'
import { processAttachment, type ChatwootAttachment } from '@/lib/media/process'
import type { InboxConfig } from '@/lib/types'
import { isQStashEnabled, scheduleSlaTakeover } from '@/lib/qstash'
import { normalizePhone, toBrazilWhatsApp } from '@/lib/phone'
import { findReseller } from '@/lib/resellers'
import {
  decideDispatch, mergeItems, splitItemsByQuote, getOpenSolicitacao, openSolicitacao,
  closeSolicitacao, addToSolicitacao, markSent,
} from '@/lib/solicitacoes'
import { buildGroupMessage, buildQuoteConfirmation } from '@/lib/quote-messages'
import { buildResellerDirective, buildQuoteContextDirective } from '@/lib/agent-directives'
import { reachOutToClient } from '@/lib/proactive-client'
import { clientSaidAOG } from '@/lib/urgency-guard'
import { isHumanHandling } from '@/lib/human-handoff'
import { clearAIDisabled } from '@/lib/ia-disable'
import { mentionsPartNumberCandidate, SILENT_CAPTURE_DIRECTIVE } from '@/lib/quote-capture'

/**
 * Context captured at webhook time and carried through the debounce queue,
 * so the worker can fully process a (possibly combined) message without the
 * original HTTP request.
 */
export interface IncomingContext {
  chatwootInboxId: number
  conversationId: number
  sessionId: string
  senderName: string | null
  senderPhone: string | null
  senderIdent: string | null
  chatId: string | null
  chatwootContactId: number | null
  labels: string[]
  // Anexos (PDF/imagem/áudio/planilha) NÃO extraídos ainda — o worker extrai
  // depois do debounce (em paralelo) pra não estourar o tempo do webhook.
  attachments?: ChatwootAttachment[]
}

/**
 * Drena todas as mensagens pendentes da sessão e, se houver anexos, extrai
 * o texto de TODOS em paralelo (PDF/imagem/áudio/planilha) e concatena.
 * Roda no worker (60s) — fora do webhook — pra aguentar PDFs pesados.
 */
export async function drainAndBuildContent(sessionId: string): Promise<{
  content: string
  context: IncomingContext | null
  count: number
  /** Linhas reivindicadas — o chamador tem que concluir (completePending) ou devolver (releasePending). */
  ids: string[]
  /** 1 = primeira tentativa; >1 = reprocessamento depois de falha. */
  attempt: number
}> {
  const { combinedContent, context, attachments, ids, attempt, skippedAttachments } = await drainPending(sessionId)
  let content = combinedContent
  const atts = (attachments as ChatwootAttachment[] | undefined) ?? []

  if (atts.length > 0) {
    // Limita a 8 anexos pra evitar abuso; extrai em PARALELO (tempo = mais lento, não soma)
    const results = await Promise.all(
      atts.slice(0, 8).map(att =>
        processAttachment(att).catch(err => {
          console.warn('[drain] attachment extract error:', err)
          return null
        })
      )
    )
    const extracted = results.filter((t): t is string => !!t)
    if (extracted.length > 0) {
      content = content ? `${content}\n\n${extracted.join('\n\n')}` : extracted.join('\n\n')
    }
    console.log(`[drain] ${sessionId}: extraídos ${extracted.length}/${atts.length} anexos`)
  }

  // Anexo que já derrubou tentativas anteriores fica de fora — o cliente recebe resposta
  // (a IA pede o PN por texto) em vez de a mensagem travar na fila.
  if (skippedAttachments > 0) {
    const note = `[O cliente enviou ${skippedAttachments === 1 ? 'um anexo' : `${skippedAttachments} anexos`} que não conseguimos abrir automaticamente.]`
    content = content ? `${content}\n\n${note}` : note
    console.warn(`[drain] ${sessionId}: ${skippedAttachments} anexo(s) ignorado(s) após falhas repetidas (tentativa ${attempt})`)
  }

  return { content, context: (context as IncomingContext | null), count: ids.length, ids, attempt }
}

/**
 * Builds the agent tool-set for a conversation, encapsulating label mutation.
 * Extracted so the same tools can be reused outside processIncomingMessage
 * (e.g. during a takeover flow) without duplicating logic.
 */
export function buildAgentTools(params: {
  inbox: InboxConfig
  conversationId: number
  contactId: string
  senderName: string | null
  senderPhone: string | null
  chatwootCfg: { baseUrl: string; accountId: number; userToken: string }
  initialLabels: string[]
  sessionId: string
  reseller: { name: string } | null
  /**
   * Captura silenciosa (atendente humano na conversa): a IA não fala com o cliente,
   * só registra a cotação e dispara no grupo. Reduz o conjunto de tools ao essencial —
   * sem mexer em etiqueta de atendimento e sem chamar_especialista (a conversa JÁ está
   * com humano; remover a etiqueta de novo ou avisar o grupo seria ruído).
   */
  silentMode?: boolean
}): { tools: Record<string, unknown>; getLabels: () => string[] } {
  const { inbox, conversationId, contactId, senderName, senderPhone, chatwootCfg, sessionId, reseller } = params
  const silentMode = !!params.silentMode
  let labelsState = [...params.initialLabels]
  const labelEnum = z.enum(BUSINESS_LABELS)

  const tools = {
    add_label: tool({
      description: 'Adiciona uma etiqueta de negócio à conversa atual.',
      inputSchema: z.object({ label: labelEnum }),
      execute: async ({ label }: { label: typeof BUSINESS_LABELS[number] }) => {
        labelsState = await addLabel(chatwootCfg, conversationId, labelsState, label)
        await updateContactLabels(contactId, labelsState)
        return { ok: true, labels: labelsState }
      },
    }),
    remove_label: tool({
      description: 'Remove uma etiqueta de negócio da conversa atual.',
      inputSchema: z.object({ label: labelEnum }),
      execute: async ({ label }: { label: typeof BUSINESS_LABELS[number] }) => {
        labelsState = await removeLabel(chatwootCfg, conversationId, labelsState, label)
        await updateContactLabels(contactId, labelsState)
        return { ok: true, labels: labelsState }
      },
    }),
    chamar_especialista: tool({
      description: 'Passa a conversa para um atendente humano e avisa o time. CHAME quando o cliente pedir PRAZO DE ENTREGA (nunca informe prazo você mesmo), quando pedir algo que você não pode responder, ou quando pedir para falar com uma pessoa. Depois de chamar, responda ao cliente de forma simpática dizendo que um especialista já vai assumir.',
      inputSchema: z.object({
        motivo: z.string().describe('Motivo curto: "prazo", "negociação", "pediu humano", etc.'),
      }),
      execute: async ({ motivo }: { motivo: string }) => {
        // Tira a etiqueta de atendimento_ia: a IA para de responder e o humano assume.
        try {
          labelsState = await removeLabel(chatwootCfg, conversationId, labelsState, SYSTEM_LABEL)
          await updateContactLabels(contactId, labelsState)
        } catch (err) {
          console.warn(`[chamar_especialista] falha ao remover ${SYSTEM_LABEL}:`, err)
        }

        // Avisa o time no grupo (best-effort — não pode derrubar o atendimento).
        try {
          const sellerPhone = (inbox as unknown as { seller_phone?: string | null }).seller_phone
          if (sellerPhone && inbox.quepasa_host && inbox.quepasa_token) {
            const chatwootUrl = `${inbox.chatwoot_base_url}/app/accounts/${inbox.chatwoot_account_id}/conversations/${conversationId}`
            const aviso = [
              '🙋 *ATENDIMENTO HUMANO SOLICITADO*', '',
              `👤 *Cliente:* ${senderName ?? '(sem nome)'}`,
              senderPhone ? `📱 *WhatsApp:* ${senderPhone}` : null,
              `📌 *Motivo:* ${motivo}`, '',
              '🔗 Assumir em:', chatwootUrl,
            ].filter(Boolean).join('\n')
            await sendMessage({ host: inbox.quepasa_host, token: inbox.quepasa_token }, sellerPhone, aviso)
          }
        } catch (err) {
          console.warn('[chamar_especialista] falha ao avisar o grupo:', err)
        }

        console.log(`[chamar_especialista] conversa ${conversationId} passada ao humano — motivo: ${motivo}`)
        return { ok: true, transferido: true }
      },
    }),
    validate_part_number: tool({
      description: 'Valida se o texto é um Part Number aeronáutico legítimo. ' +
                   'Cobre MIL-SPEC (AN/MS/NAS/M-series), NSN, ATA e fabricantes ' +
                   '(Cessna, Garmin, Beechcraft, Piper, Honeywell, headsets Bose/Lightspeed/David Clark, etc.). ' +
                   'Retorna formato, fabricante, confidence e PN normalizado.',
      inputSchema: z.object({
        candidate: z.string().describe('O texto fornecido pelo cliente, possível PN'),
      }),
      execute: async ({ candidate }: { candidate: string }) => {
        const result = await validatePartNumber(candidate)
        console.log(`[validate_pn] "${candidate}" → valid=${result.valid} format=${result.format}`)
        return result
      },
    }),
    extract_part_numbers: tool({
      description: 'Extrai uma lista de Part Numbers candidatos de um blob de texto (útil quando cliente manda planilha, PDF ou lista com múltiplos PNs). Retorna array de candidatos com contexto e quantidade se identificável.',
      inputSchema: z.object({
        text: z.string().describe('O texto completo de onde extrair PNs (ex: conteúdo de planilha ou PDF)'),
      }),
      execute: async ({ text }: { text: string }) => {
        const result = await extractPartNumbersFromText(text)
        console.log(`[extract_pn] found ${result.length} candidates`)
        return { items: result }
      },
    }),
    envia_pn: tool({
      description: 'Envia lead qualificado ao grupo do vendedor. Aceita 1+ items (Part Number + quantidade). CHAME quando tiver todos os dados. Sempre passe a lista COMPLETA e atual de PNs. Se a origem for consultor/revendedor, passe client_name e client_phone do cliente final. Use forcar_nova=true só quando o cliente confirmar que é uma NOVA cotação após um possivel_duplicata.',
      inputSchema: z.object({
        items: z.array(z.object({
          part_number: z.string(),
          quantity: z.string(),
          notes: z.string().optional(),
        })).min(1),
        urgency: z.enum(['AOG', 'rotina']),
        general_notes: z.string().optional().describe('Contexto adicional: aeronave (ex. "Aeronave: Cessna 172"), urgência operacional, frequência de uso, etc.'),
        client_name: z.string().optional().describe('Nome do cliente final DITO NA CONVERSA pelo consultor (obrigatório quando a origem é consultor/revendedor). NUNCA use nome tirado de dentro do documento/PDF — cabeçalho de documento é da empresa emissora, não do cliente.'),
        client_phone: z.string().optional().describe('Número do cliente final DITO NA CONVERSA pelo consultor (obrigatório quando a origem é consultor/revendedor). NUNCA use telefone tirado de dentro do documento/PDF.'),
        forcar_nova: z.boolean().optional().describe('true só quando o cliente confirmou que é uma NOVA cotação após um possivel_duplicata.'),
      }),
      execute: async (args) => {
        // 1. Cliente final. Número SEMPRE canonicalizado (55 + DDD + 9) — mesma forma
        //    usada quando o cliente responder, pra a chave e o proativo baterem.
        //    clientPhone = telefone real (pode ser null em canais sem telefone: site/email).
        //    clientKey  = chave de dedup da solicitação: telefone real → JID da sessão
        //    CANONICALIZADO (nunca o JID cru — senderPhone null gerava chave
        //    "55...@s.whatsapp.net" que não casava com a canônica e duplicava a solicitação).
        const sessionPhone = sessionId.includes('@s.whatsapp.net') ? toBrazilWhatsApp(sessionId) : ''
        const clientPhone = toBrazilWhatsApp(args.client_phone) || toBrazilWhatsApp(senderPhone) || sessionPhone || null
        const clientKey = clientPhone ?? sessionId
        const clientName = (args.client_name && args.client_name.trim())
          || (senderName && senderName.trim()) || null

        // Revendedor SEMPRE precisa do telefone do cliente final (é a chave + destino do proativo).
        if (reseller && !toBrazilWhatsApp(args.client_phone)) {
          console.log('[envia_pn] revendedor sem client_phone → faltou_cliente')
          return { status: 'faltou_cliente' as const }
        }

        // TRAVA: descrição de peça NÃO é Part Number. Se algum item veio como frase
        // ("Antenas de CHT do Garmin G3X", "Par de luzes de navegação"), NÃO cria cotação —
        // devolve a lista pro agente pedir o PN real de cada um. Nada de descrição no grupo.
        const descricoes = args.items.filter(it => isLikelyDescription(it.part_number))
        if (descricoes.length > 0) {
          console.log(`[envia_pn] ${descricoes.length}/${args.items.length} item(s) são descrição, não PN → faltou_pn`)
          return { status: 'faltou_pn' as const, descricoes: descricoes.map(d => d.part_number) }
        }

        // TRAVA DE AOG: só é AOG se o CLIENTE escreveu "AOG". "urgente"/"emergência"/
        // "aeronave parada" NÃO classificam sozinhos — senão todo mundo vira AOG e a
        // prioridade real se perde. Se a IA marcou AOG sem a palavra, cai pra rotina.
        let urgency: 'AOG' | 'rotina' = args.urgency
        if (urgency === 'AOG' && !(await clientSaidAOG(sessionId))) {
          console.warn(`[envia_pn] ⚠️ AOG marcado sem o cliente dizer "AOG" → rebaixado pra rotina`)
          urgency = 'rotina'
        }

        console.log(`[envia_pn] firing items=${args.items.length} urg=${urgency} client=${clientName} key=${clientKey} reseller=${reseller?.name ?? '-'} forcarNova=${!!args.forcar_nova}`)

        // 2. Solicitação (fecha a aberta se forçar nova)
        if (args.forcar_nova) {
          const aberta = await getOpenSolicitacao(clientKey)
          if (aberta) await closeSolicitacao(aberta.id)
        }
        const sol = (await getOpenSolicitacao(clientKey)) ?? (await openSolicitacao({
          clientPhone: clientKey, clientName, originSessionId: sessionId,
          viaReseller: !!reseller, resellerName: reseller?.name ?? null,
          resellerPhone: reseller ? (normalizePhone(senderPhone) || null) : null, // dígitos crus (pode ser US)
        }))

        // 3. Decisão de disparo (trava determinística anti-duplicação)
        const decision = decideDispatch(sol, args.items)
        if (decision.action === 'possivel_duplicata') {
          console.log(`[envia_pn] possivel_duplicata sol=${sol.numero} — não dispara`)
          return { status: 'possivel_duplicata' as const, numero: sol.numero }
        }

        // Lista COMPLETA e atual (mescla o que já tinha com o lote novo) — é ela que
        // vai no grupo, na planilha e fica gravada. Garante que a ATUALIZAÇÃO nunca sai parcial.
        const fullItems = mergeItems(sol.items ?? [], args.items)

        // 4. Cria leads só pros PNs realmente inéditos NA SOLICITAÇÃO (não em decision.novos:
        // num retry após falha de envio ao grupo, decision volta 'enviada' com todos os
        // items — e sem este split os leads duplicariam).
        const { novos: trulyNew } = splitItemsByQuote(args.items, sol.part_numbers)
        const leadIds: string[] = []
        for (const item of trulyNew) {
          const lead = await createLead({
            contact_id: contactId,
            part_number: item.part_number,
            quantity: item.quantity,
            urgency: urgency,
            customer_name: clientName,
            customer_phone: clientPhone,
            notes: item.notes ?? args.general_notes ?? null,
          })
          leadIds.push(lead.id)
        }
        await addToSolicitacao(sol.id, fullItems, leadIds)

        let sheetUrl: string | null = null
        try {
          const sheet = await createPartsSheet({
            customerName: clientName,
            customerPhone: clientPhone,
            items: fullItems.map(i => ({ part_number: i.part_number, quantity: i.quantity })),
            urgency: urgency,
          })
          sheetUrl = sheet.url
          console.log(`[envia_pn] sheet created: ${sheet.url}`)
          // Atualiza TODOS os leads da solicitação (antigos + novos) com a planilha atual,
          // pra não ficar link velho nos leads das rodadas anteriores.
          const allLeadIds = Array.from(new Set([...sol.lead_ids, ...leadIds]))
          if (allLeadIds.length) {
            const admin = getAdminClient()
            await admin.from('leads').update({ sheet_url: sheetUrl }).in('id', allLeadIds)
          }
        } catch (err) {
          const errMsg = (err as Error).message ?? String(err)
          console.warn(`[envia_pn] sheet creation failed (non-fatal): ${errMsg.slice(0, 500)}`)
          if (leadIds.length) {
            try {
              const admin = getAdminClient()
              await admin.from('leads').update({ notes: `[sheet_error] ${errMsg.slice(0, 400)}` }).in('id', leadIds)
            } catch {}
          }
        }

        // Seller notification — QuePasa from THIS inbox or fallback to any inbox with QuePasa
        const sellerPhone = (inbox as unknown as { seller_phone?: string | null }).seller_phone
        let quepasaCfg: { host: string; token: string } | null = null
        if (inbox.quepasa_host && inbox.quepasa_token) {
          quepasaCfg = { host: inbox.quepasa_host, token: inbox.quepasa_token }
        } else {
          const admin = getAdminClient()
          const { data: gw } = await admin
            .from('inboxes')
            .select('quepasa_host, quepasa_token')
            .not('quepasa_host', 'is', null)
            .not('quepasa_token', 'is', null)
            .eq('enabled', true)
            .limit(1)
            .maybeSingle()
          if (gw?.quepasa_host && gw?.quepasa_token) {
            quepasaCfg = { host: gw.quepasa_host, token: gw.quepasa_token }
          }
        }

        const channelLabel = (() => {
          if (inbox.quepasa_host) return 'WhatsApp'
          const lower = inbox.name.toLowerCase()
          const hasIG = lower.includes('instagram') || lower.includes('direct') || /\big\b/.test(lower)
          const hasMSG = lower.includes('messenger') || /\bmsg\b/.test(lower) || /\bfb\b/.test(lower) || lower.includes('facebook')
          if (hasIG && hasMSG) return `Instagram/Messenger (${inbox.name})`
          if (hasIG) return `Instagram (${inbox.name})`
          if (hasMSG) return `Messenger (${inbox.name})`
          if (lower.includes('site') || lower.includes('web') || lower.includes('widget')) return `Site (${inbox.name})`
          if (lower.includes('email') || lower.includes('mail')) return `Email (${inbox.name})`
          return inbox.name
        })()

        let groupSent = false
        if (sellerPhone && quepasaCfg) {
          const chatwootUrl = `${inbox.chatwoot_base_url}/app/accounts/${inbox.chatwoot_account_id}/conversations/${conversationId}`
          const sellerMsg = buildGroupMessage({
            action: decision.action, numero: sol.numero, channelLabel,
            clientName, clientPhone, urgency: urgency, items: fullItems,
            generalNotes: args.general_notes ?? null, resellerName: reseller?.name ?? null,
            sheetUrl, chatwootUrl, handledByHuman: silentMode,
          })
          groupSent = await sendMessage(quepasaCfg, sellerPhone, sellerMsg)
          if (!groupSent) console.warn(`[envia_pn] grupo NÃO recebeu (gateway?) — solicitação segue não-enviada pra redispatch`)
        } else {
          console.warn(`[envia_pn] seller_phone or QuePasa fallback not available for inbox ${inbox.id}`)
        }

        // Primeira vez: marca enviada SÓ se o grupo recebeu de fato — se o gateway
        // caiu, a solicitação fica "não-enviada" e a próxima chamada redispara
        // (leads não duplicam: trulyNew fica vazio). Etiqueta de qualificação
        // (NUNCA orcamento_enviado): cliente direto → própria conversa; revendedor →
        // conversa do CLIENTE (dentro do reachOutToClient), nunca a do revendedor.
        if (decision.action === 'enviada') {
          if (groupSent) await markSent(sol.id)
          if (!reseller) {
            labelsState = await addLabel(chatwootCfg, conversationId, labelsState, 'orçamento_pendente')
            await updateContactLabels(contactId, labelsState)
          }
        }

        // Fase B: alcance proativo ao cliente — só na 1ª vez REALMENTE despachada e
        // quando veio via revendedor (gated no groupSent pra não duplicar no retry).
        if (decision.action === 'enviada' && groupSent && reseller && clientPhone && clientName) {
          try {
            await reachOutToClient({
              chatwootCfg, inboxId: inbox.chatwoot_inbox_id,
              clientPhone, clientName, resellerName: reseller.name,
              items: fullItems.map(i => ({ part_number: i.part_number, quantity: i.quantity })),
              quepasaCfg, qualificationLabel: 'orçamento_pendente',
            })
          } catch (err) {
            console.warn(`[envia_pn] proativo falhou (não fatal): ${(err as Error).message?.slice(0, 200)}`)
          }
        }

        // Confirmação PADRÃO montada pelo sistema (com a listagem dos PNs). O agente
        // deve responder isto VERBATIM — sem isso ele improvisava o formato e resumia
        // com "Total de itens: 38" em vez de listar os PNs.
        const respostaPronta = buildQuoteConfirmation({
          action: decision.action, numero: sol.numero, clientName, clientPhone,
          urgency: urgency, items: fullItems, resellerName: reseller?.name ?? null,
        })

        // sheet_url NÃO volta pro modelo de propósito: o link da planilha é interno
        // (vai só pro grupo do vendedor). Se voltasse, a IA mandava pro cliente.
        // `ok: true` mantém compat com a diretiva do agente (que espera {ok:true} pra fechar).
        return {
          ok: true, status: decision.action, numero: sol.numero, lead_ids: leadIds,
          count: trulyNew.length, group_delivered: groupSent,
          resposta_pronta: respostaPronta,
        }
      },
    }),
  }

  if (silentMode) {
    const { validate_part_number, extract_part_numbers, envia_pn } = tools
    return {
      tools: { validate_part_number, extract_part_numbers, envia_pn },
      getLabels: () => labelsState,
    }
  }

  return { tools, getLabels: () => labelsState }
}

/**
 * Chave da solicitação do cliente: telefone real → JID da sessão canonicalizado →
 * sessionId cru (site/email). Tem que ser idêntica nos dois lados senão a dedup fura.
 */
function solicitacaoKey(sessionId: string, senderPhone: string | null): string {
  return toBrazilWhatsApp(senderPhone)
    || (sessionId.includes('@s.whatsapp.net') ? toBrazilWhatsApp(sessionId) : '')
    || sessionId
}

/**
 * Atendente humano conduzindo a conversa: a IA NÃO fala com o cliente, mas a cotação
 * vai pro grupo AGORA (antes, esperava os 15 min do resgate automático — ou nunca saía,
 * quando o atendente tinha falado nas últimas 24h). O texto gerado é descartado.
 * Best-effort: falhar aqui não pode derrubar o resto do fluxo.
 */
async function captureQuoteSilently(p: {
  inbox: InboxConfig
  ctx: IncomingContext
  content: string
  contactId: string
  chatwootCfg: { baseUrl: string; accountId: number; userToken: string }
  reseller: { name: string } | null
}): Promise<boolean> {
  const { inbox, ctx, content, contactId, chatwootCfg, reseller } = p
  if (!mentionsPartNumberCandidate(content)) {
    console.log(`[captura-silenciosa] ${ctx.sessionId}: mensagem sem Part Number — nada a disparar`)
    return false
  }
  try {
    const { tools } = buildAgentTools({
      inbox, conversationId: ctx.conversationId, contactId,
      senderName: ctx.senderName, senderPhone: ctx.senderPhone, chatwootCfg,
      initialLabels: ctx.labels, sessionId: ctx.sessionId, reseller, silentMode: true,
    })
    const openSol = await getOpenSolicitacao(solicitacaoKey(ctx.sessionId, ctx.senderPhone))
    const extraContext = [
      SILENT_CAPTURE_DIRECTIVE,
      reseller ? buildResellerDirective(reseller.name) : '',
      openSol ? buildQuoteContextDirective({ numero: openSol.numero, resellerName: openSol.reseller_name, partNumbers: openSol.part_numbers }) : '',
    ].join('')
    const openai = await loadOpenAIConfig()
    // saveAssistantMessage:false — o cliente não recebe nada; salvar faria a IA achar
    // depois que já tinha falado com ele.
    await runAgent(
      ctx.sessionId, content, inbox.system_prompt, openai.apiKey, openai.model,
      tools, ctx.labels,
      { extraContext, saveUserMessage: false, saveAssistantMessage: false },
    )
    console.log(`[captura-silenciosa] ${ctx.sessionId}: rodou com atendente humano na conversa`)
    return true
  } catch (err) {
    console.error(`[captura-silenciosa] ${ctx.sessionId} falhou (não fatal):`, err)
    return false
  }
}

/**
 * Full processing pipeline for a Contact message (or combined batch).
 * Extracted from the webhook so it can run either inline OR from the
 * QStash-backed debounce worker (/api/process-pending).
 */
export async function processIncomingMessage(
  inbox: InboxConfig,
  ctx: IncomingContext,
  content: string,
  opts: {
    /** Tentativa anterior falhou no meio: a mensagem do cliente pode já estar na memória. */
    reprocessing?: boolean
    /**
     * Chamado assim que a resposta sai pro cliente. O worker tira a mensagem da fila AQUI
     * (e não no fim): se algo falhar depois, o retry não manda a resposta de novo.
     */
    onReplySent?: () => Promise<void>
  } = {},
): Promise<void> {
  const {
    conversationId, sessionId, senderName, senderPhone, senderIdent,
    chatId, chatwootContactId, labels,
  } = ctx

  // Upsert contact
  const { contact, wasNew } = await upsertContact({
    inbox_id: inbox.id,
    chatwoot_conversation_id: conversationId,
    chatwoot_contact_id: chatwootContactId,
    name: senderName ?? null,
    phone_number: senderPhone ?? null,
    whatsapp_identifier: senderIdent ?? null,
    current_labels: labels,
    last_message: content,
    last_message_at: new Date().toISOString(),
  })

  // Save the (combined) customer message to memory. No reprocessamento a tentativa
  // anterior pode ter salvo antes de falhar — não duplica o turno do cliente.
  const alreadySaved = !!opts.reprocessing && await recentUserMessageExists(sessionId, content)
  if (!alreadySaved) {
    await saveMessage(sessionId, 'user', content)
  }

  const chatwootCfg = {
    baseUrl: inbox.chatwoot_base_url,
    accountId: inbox.chatwoot_account_id,
    userToken: inbox.chatwoot_user_token,
  }

  // Detecção de revendedor: usa senderPhone e cai pro senderIdent (JID do WhatsApp,
  // ex. "17285006474@s.whatsapp.net") quando o phone_number vem vazio no evento do webhook.
  // Sem esse fallback, um consultor (ex.: Marco Antônio, número US) era tratado como cliente normal.
  const reseller = await findReseller(senderPhone || senderIdent)

  // Dois motivos pra IA não falar com o cliente:
  //  • handoff — a conversa está sem a etiqueta atendimento_ia (humano assumiu);
  //  • pausa de 24h — um atendente falou com o cliente há pouco (nota privada "#ia" reativa).
  // Consultores/revendedores ficam fora da pausa: a equipe conversa com eles o tempo todo
  // e a IA é quem dispara as cotações deles no grupo — pausar 24h perderia cotação.
  const hasAtendimentoIA = labels.includes(SYSTEM_LABEL)
  const handoff = !hasAtendimentoIA && !wasNew
  const pausaHumana = !handoff && !reseller && await isHumanHandling(sessionId)

  if (handoff || pausaHumana) {
    console.log(`[process] ${handoff ? 'handoff: humano assumiu' : 'atendente humano conduzindo (pausa 24h)'} conversation=${conversationId} — IA calada com o cliente`)

    // 🔑 A IA fica CALADA com o cliente, mas a COTAÇÃO vai pro grupo AGORA.
    // Antes, a cotação esperava os 15 min do resgate automático (caso Newton, 19/10/2026:
    // PN às 16:07, grupo só às 16:23) — e na pausa de 24h não chegava nunca.
    await captureQuoteSilently({ inbox, ctx, content, contactId: contact.id, chatwootCfg, reseller })

    // SLA: se ninguém responder em N min, a IA assume (Parte B do spec). Só no handoff —
    // na pausa de 24h quem está conduzindo é um humano de propósito.
    const slaEnabled = (process.env.SLA_TAKEOVER_ENABLED ?? 'true') === 'true'
    if (handoff && slaEnabled && isQStashEnabled() && !!inbox.quepasa_host && !!inbox.quepasa_token) {
      const min = parseInt(process.env.SLA_TAKEOVER_MIN ?? '15', 10)
      try {
        await scheduleSlaTakeover(sessionId, new Date().toISOString(), min * 60, { conversationId, chatwootInboxId: ctx.chatwootInboxId })
      } catch (err) {
        console.warn(`[process] scheduleSlaTakeover falhou:`, err)
      }
    }
    return
  }

  // Chegou aqui com a etiqueta = alguém religou a IA nesta conversa. Limpa um
  // desligamento explícito anterior, senão o resgate de 15 min ficaria travado pra sempre.
  if (hasAtendimentoIA) await clearAIDisabled(sessionId)

  const useQuepasa = !!(inbox.quepasa_host && inbox.quepasa_token)
  console.log(`[process] inbox=${inbox.id} conv=${conversationId} wasNew=${wasNew} hasIA=${hasAtendimentoIA} outbound=${useQuepasa ? 'quepasa' : 'chatwoot'}`)

  // 🏷️ Marca a conversa como "da IA" ANTES de responder.
  // No WhatsApp uma automação do Chatwoot põe a etiqueta ao abrir a conversa; no SITE,
  // Instagram e e-mail NÃO existe essa automação. Se a etiqueta só entrasse depois da
  // resposta e o envio falhasse (caso real: conversa 521 do site, 26/10/2026), a conversa
  // ficava para sempre sem etiqueta — e da 2ª mensagem em diante a IA entendia "humano
  // assumiu" e calava, sem nenhum humano ter tocado nela.
  let labelsNow = labels
  if (!hasAtendimentoIA && wasNew) {
    try {
      labelsNow = await addLabel(chatwootCfg, conversationId, labels, SYSTEM_LABEL)
      await updateContactLabels(contact.id, labelsNow)
    } catch (err) {
      console.warn(`[process] etiqueta inicial falhou (não fatal):`, err)
    }
  }

  const { tools, getLabels } = buildAgentTools({
    inbox, conversationId, contactId: contact.id,
    senderName, senderPhone, chatwootCfg, initialLabels: labelsNow,
    sessionId, reseller,
  })

  // Contexto extra pro agente: origem revendedor + estado da solicitação aberta do cliente.
  // A solicitação é keyada por telefone NORMALIZADO (não por sessionId) → robusto ao formato
  // do identificador. Este é o mecanismo confiável de "o agente lembra do contexto".
  const openSol = await getOpenSolicitacao(solicitacaoKey(sessionId, senderPhone))
  const extraContext = [
    reseller ? buildResellerDirective(reseller.name) : '',
    openSol ? buildQuoteContextDirective({ numero: openSol.numero, resellerName: openSol.reseller_name, partNumbers: openSol.part_numbers }) : '',
  ].join('')

  const openai = await loadOpenAIConfig()
  // saveUserMessage: false — a mensagem do cliente JÁ foi salva no início deste
  // pipeline; deixar o runAgent salvar de novo duplicava TODO turno do cliente na
  // memória (metade do histórico que o modelo lê virava repetição).
  const reply = await runAgent(
    sessionId, content, inbox.system_prompt,
    openai.apiKey, openai.model, tools, getLabels(),
    { extraContext, saveUserMessage: false },
  )
  console.log(`[process] replyLen=${reply.length}`)

  if (useQuepasa) {
    if (!chatId) {
      console.warn(`[process] QuePasa precisa de chatId mas nenhum foi extraido — pulando reply`)
      return
    }
    await sendMessage({ host: inbox.quepasa_host!, token: inbox.quepasa_token! }, chatId, reply)
  } else {
    await sendChatwootReply(chatwootCfg, conversationId, reply)
  }

  // A resposta JÁ saiu: daqui pra frente nada pode lançar erro — o worker trataria como
  // falha e devolveria a mensagem pra fila (resposta duplicada pro cliente).
  if (opts.onReplySent) {
    try {
      await opts.onReplySent()
    } catch (err) {
      console.warn(`[process] onReplySent falhou (não fatal):`, err)
    }
  }

  // Rede de segurança: se a etiqueta inicial não entrou (ex.: conversa que já existia
  // antes da IA assumir), garante depois da resposta.
  if (!getLabels().includes(SYSTEM_LABEL)) {
    try {
      const finalLabels = await addLabel(chatwootCfg, conversationId, getLabels(), SYSTEM_LABEL)
      await updateContactLabels(contact.id, finalLabels)
    } catch (err) {
      console.warn(`[process] etiqueta pós-resposta falhou (não fatal):`, err)
    }
  }
}
