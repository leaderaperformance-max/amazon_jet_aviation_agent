import { describe, it, expect } from 'vitest'
import { sniffKind, resolveAttachmentKind } from '@/lib/media/sniff'

const pdf = Buffer.from('%PDF-1.4\n%âãÏÓ', 'latin1')
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00])
const ogg = Buffer.from('OggS\u0000\u0002', 'latin1')
const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')
const csv = Buffer.from('ITEM,PART NUMBER,QTY\n01,LW-13377,1\n')

describe('sniffKind: o que o arquivo É, pelos primeiros bytes', () => {
  it('reconhece os formatos que a equipe manda', () => {
    expect(sniffKind(pdf)).toBe('pdf')
    expect(sniffKind(jpeg)).toBe('image')
    expect(sniffKind(png)).toBe('image')
    expect(sniffKind(svg)).toBe('image')
    expect(sniffKind(zip)).toBe('zip')
    expect(sniffKind(ogg)).toBe('audio')
  })

  it('texto puro (CSV) não tem assinatura — devolve null e cai pros metadados', () => {
    expect(sniffKind(csv)).toBeNull()
  })

  it('buffer vazio não quebra', () => {
    expect(sniffKind(Buffer.alloc(0))).toBeNull()
  })
})

describe('resolveAttachmentKind: os bytes mandam mais que o metadado do Chatwoot', () => {
  // Caso real 10/12/2026: o Chatwoot entregou o RFQ da MOB Aviation (34 itens)
  // com content_type "image/svg+xml". O PDF foi tratado como imagem e sumiu.
  it('PDF rotulado como image/svg+xml continua sendo PDF', () => {
    const kind = resolveAttachmentKind(
      { extension: 'pdf', content_type: 'image/svg+xml', file_type: 'file' },
      pdf,
    )
    expect(kind).toBe('pdf')
  })

  it('imagem de verdade continua imagem', () => {
    expect(resolveAttachmentKind({ extension: 'jpeg', content_type: 'image/jpeg', file_type: 'image' }, jpeg)).toBe('image')
  })

  it('áudio de verdade continua áudio', () => {
    expect(resolveAttachmentKind({ extension: 'oga', content_type: 'audio/opus', file_type: 'audio' }, ogg)).toBe('audio')
  })

  it('xlsx (zip por dentro) vira planilha, não arquivo desconhecido', () => {
    expect(resolveAttachmentKind({ extension: 'xlsx', content_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }, zip)).toBe('spreadsheet')
  })

  it('CSV sem assinatura é resolvido pela extensão', () => {
    expect(resolveAttachmentKind({ extension: 'csv', content_type: 'text/csv' }, csv)).toBe('spreadsheet')
  })

  it('sem buffer, decide pelos metadados (mesmo comportamento de antes)', () => {
    expect(resolveAttachmentKind({ extension: 'pdf', content_type: 'application/pdf' }, null)).toBe('pdf')
    expect(resolveAttachmentKind({ content_type: 'audio/ogg', file_type: 'audio' }, null)).toBe('audio')
  })

  it('extensão pdf vence content_type de imagem mesmo sem os bytes', () => {
    expect(resolveAttachmentKind({ extension: 'pdf', content_type: 'image/svg+xml' }, null)).toBe('pdf')
  })

  it('tipo desconhecido devolve null', () => {
    expect(resolveAttachmentKind({ extension: 'bin', content_type: 'application/octet-stream' }, Buffer.from([0, 1, 2]))).toBeNull()
  })
})
