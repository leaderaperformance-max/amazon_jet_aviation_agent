/**
 * Que arquivo é esse, de verdade.
 *
 * O metadado do Chatwoot não é confiável: em 10/12/2026 um RFQ em PDF (34 itens)
 * chegou com `content_type: "image/svg+xml"`. Como o roteamento olhava
 * `content_type.startsWith('image/')` antes de PDF, o documento foi mandado pro
 * analisador de imagem, falhou e sumiu em silêncio — e a IA disparou uma cotação
 * com Part Numbers de uma conversa de dois dias antes.
 *
 * Ordem de confiança: bytes do arquivo → extensão → content_type.
 */

export type AttachmentKind = 'audio' | 'image' | 'pdf' | 'spreadsheet'

/** O que os primeiros bytes dizem. `zip` cobre xlsx/docx (a extensão desempata). */
export type SniffedKind = 'pdf' | 'image' | 'audio' | 'video' | 'zip'

function startsWith(buf: Buffer, bytes: number[], offset = 0): boolean {
  if (buf.length < offset + bytes.length) return false
  return bytes.every((b, i) => buf[offset + i] === b)
}

export function sniffKind(buf: Buffer | null | undefined): SniffedKind | null {
  if (!buf || buf.length < 4) return null

  if (startsWith(buf, [0x25, 0x50, 0x44, 0x46])) return 'pdf'               // %PDF
  if (startsWith(buf, [0xff, 0xd8, 0xff])) return 'image'                   // JPEG
  if (startsWith(buf, [0x89, 0x50, 0x4e, 0x47])) return 'image'             // PNG
  if (startsWith(buf, [0x47, 0x49, 0x46, 0x38])) return 'image'             // GIF8
  if (startsWith(buf, [0x52, 0x49, 0x46, 0x46]) && startsWith(buf, [0x57, 0x45, 0x42, 0x50], 8)) return 'image' // RIFF/WEBP
  if (startsWith(buf, [0x50, 0x4b, 0x03, 0x04])) return 'zip'               // xlsx/docx
  if (startsWith(buf, [0x4f, 0x67, 0x67, 0x53])) return 'audio'             // OggS
  if (startsWith(buf, [0x49, 0x44, 0x33])) return 'audio'                   // ID3 (mp3)
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return 'audio'           // MPEG frame
  if (startsWith(buf, [0x66, 0x74, 0x79, 0x70], 4)) return 'video'          // ....ftyp (mp4/m4a)

  // SVG e XML são texto; só os primeiros bytes bastam pra reconhecer.
  const head = buf.subarray(0, 200).toString('latin1').trimStart().toLowerCase()
  if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) return 'image'

  return null
}

interface AttachmentMeta {
  extension?: string
  content_type?: string
  file_type?: string
}

const SPREADSHEET_EXT = new Set(['csv', 'xlsx', 'xls', 'tsv'])
const IMAGE_EXT = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'heic', 'svg'])
const AUDIO_EXT = new Set(['ogg', 'oga', 'opus', 'mp3', 'm4a', 'wav', 'aac', 'amr', 'flac'])

/** Decide como tratar o anexo. `buf` é opcional: sem ele, vale só o metadado. */
export function resolveAttachmentKind(att: AttachmentMeta, buf: Buffer | null = null): AttachmentKind | null {
  const ext = att.extension?.toLowerCase().replace(/^\./, '') ?? ''
  const ct = att.content_type?.toLowerCase() ?? ''

  // 1. Os bytes. Só o zip precisa da extensão pra virar planilha.
  const sniffed = sniffKind(buf)
  if (sniffed === 'pdf') return 'pdf'
  if (sniffed === 'audio' || sniffed === 'video') return 'audio'
  if (sniffed === 'zip') return SPREADSHEET_EXT.has(ext) || ct.includes('spreadsheet') || ct.includes('excel') ? 'spreadsheet' : null
  if (sniffed === 'image') return 'image'

  // 2. A extensão. Vem do nome do arquivo que a pessoa mandou, erra menos que o content_type.
  if (ext === 'pdf') return 'pdf'
  if (SPREADSHEET_EXT.has(ext)) return 'spreadsheet'
  if (AUDIO_EXT.has(ext)) return 'audio'
  if (IMAGE_EXT.has(ext)) return 'image'

  // 3. O content_type, por último.
  if (ct === 'application/pdf') return 'pdf'
  if (ct === 'text/csv' || ct.includes('spreadsheet') || ct.includes('excel')) return 'spreadsheet'
  if (ct.startsWith('audio/') || att.file_type === 'audio') return 'audio'
  if (ct.startsWith('image/') || att.file_type === 'image') return 'image'

  return null
}
