import { downloadAttachment } from '@/lib/media/download'
import { transcribeAudio } from '@/lib/media/transcribe'
import { analyzeImage } from '@/lib/media/vision'
import { extractPdfText } from '@/lib/media/pdf'
import { resolveAttachmentKind, type AttachmentKind } from '@/lib/media/sniff'

export interface ChatwootAttachment {
  data_url?: string
  extension?: string
  content_type?: string
  file_type?: string
  file_size?: number
}

function filename(att: ChatwootAttachment): string {
  if (!att.data_url) return 'arquivo'
  try {
    const url = new URL(att.data_url)
    const last = url.pathname.split('/').filter(Boolean).pop() ?? 'arquivo'
    return decodeURIComponent(last).slice(0, 60)
  } catch {
    return 'arquivo'
  }
}

/**
 * Anexo que não deu pra ler NUNCA pode sumir calado. Em 10/12/2026 um RFQ de 34
 * itens foi descartado em silêncio e a IA, sem nada novo pra ler, disparou uma
 * cotação com Part Numbers de dois dias antes. O aviso entra na conversa pra IA
 * pedir o reenvio em vez de inventar.
 */
const NAO_INVENTE =
  'Você NÃO tem o conteúdo dele. NUNCA use Part Numbers de mensagens anteriores como se fossem deste arquivo.'

export function unreadableNotice(name: string): string {
  return `[⚠️ ANEXO NÃO LIDO — ${name}]: o sistema NÃO conseguiu ler este arquivo. ${NAO_INVENTE} ` +
    `Avise que o arquivo não pôde ser lido e peça para reenviar (ou mandar os Part Numbers por texto/foto).`
}

export function unsupportedNotice(name: string): string {
  return `[⚠️ ANEXO NÃO LIDO — ${name}]: formato não suportado (leio PDF, planilha, imagem e áudio). ${NAO_INVENTE} ` +
    `Se o arquivo deveria trazer peças, peça os Part Numbers por texto, foto ou PDF; se era outra coisa (um contato, um vídeo), ` +
    `siga a conversa normalmente sem comentar o arquivo.`
}

export function scannedPdfNotice(name: string): string {
  return `[⚠️ ANEXO NÃO LIDO — ${name}]: o PDF parece escaneado e não foi possível extrair o texto. ${NAO_INVENTE} ` +
    `Peça para tirar foto das páginas e mandar como imagem.`
}

async function extractByKind(kind: AttachmentKind, buf: Buffer, mimeType: string, name: string): Promise<string> {
  if (kind === 'audio') {
    return `[ÁUDIO TRANSCRITO]: ${await transcribeAudio(buf, mimeType)}`
  }
  if (kind === 'image') {
    return `[IMAGEM ENVIADA — análise]: ${await analyzeImage(buf, mimeType)}`
  }
  if (kind === 'spreadsheet') {
    const { extractSpreadsheetText } = await import('@/lib/media/spreadsheet')
    const { text, sheetsCount } = extractSpreadsheetText(buf)
    return `[PLANILHA — ${name}, ${sheetsCount} sheet(s)]: ${text}`
  }
  const { text, numPages } = await extractPdfText(buf)
  return `[DOCUMENTO PDF — ${name}, ${numPages}pg]: ${text}`
}

export async function processAttachment(att: ChatwootAttachment): Promise<string | null> {
  if (!att.data_url) return null
  const name = filename(att)

  try {
    // Baixa ANTES de decidir: o tipo real está nos bytes, não no metadado do Chatwoot.
    const buf = await downloadAttachment(att.data_url)
    const kind = resolveAttachmentKind(att, buf)

    if (!kind) {
      console.warn(`[media] tipo não suportado: ${att.content_type} / ${att.extension}`)
      return unsupportedNotice(name)
    }

    const mimeType = att.content_type ?? (kind === 'audio' ? 'audio/ogg' : 'image/jpeg')
    return await extractByKind(kind, buf, mimeType, name)
  } catch (err) {
    console.warn(`[media] falha lendo "${name}":`, err)
    if (err instanceof Error && err.message.includes('escaneado')) return scannedPdfNotice(name)
    return unreadableNotice(name)
  }
}

/**
 * Process an attachment we already have as a Buffer (e.g. fetched from Gmail).
 * Same logic as processAttachment but skips the download step.
 */
export async function processBuffer(
  buf: Buffer,
  mimeType: string,
  fname: string
): Promise<string | null> {
  const kind = resolveAttachmentKind(
    { content_type: mimeType, extension: fname.split('.').pop()?.toLowerCase(), file_type: mimeType.split('/')[0] },
    buf,
  )

  if (!kind) {
    console.warn(`[media] processBuffer: tipo não suportado ${mimeType}`)
    return unsupportedNotice(fname)
  }

  try {
    return await extractByKind(kind, buf, mimeType, fname)
  } catch (err) {
    console.warn(`[media] processBuffer falhou em "${fname}":`, err)
    if (err instanceof Error && err.message.includes('escaneado')) return scannedPdfNotice(fname)
    return unreadableNotice(fname)
  }
}
