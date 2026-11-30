import { deflateSync, inflateSync } from 'node:zlib'

/**
 * A small PDF writer for the reports: A4 pages, Helvetica text that wraps, coloured badges, an
 * optional logo (JPEG, or PNG with 8 bits per channel), page numbers. No dependency: the reports
 * are text and a few rules, so a full layout library would be more code than the reports.
 */

const PAGE = { w: 595.28, h: 841.89, margin: 56 }

// Helvetica advance widths for ASCII 32..126, in 1/1000 em.
const WIDTHS = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
  1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
  333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
]

export type Rgb = [number, number, number]

/** What a PDF page can show. Text outside Latin-1 becomes `?`, since the standard fonts have no more. */
export interface Logo {
  bytes: Buffer
}

interface Image {
  name: string
  width: number
  height: number
  objects: (id: number, smaskId: number | null) => Buffer[]
  hasMask: boolean
}

export function textWidth(text: string, size: number, bold = false): number {
  let total = 0
  for (const ch of text) {
    const code = ch.charCodeAt(0)
    total += code >= 32 && code <= 126 ? WIDTHS[code - 32]! : 556
  }
  return ((total * (bold ? 1.06 : 1)) / 1000) * size
}

/** Characters the font can show; the rest becomes `?`. Control characters become spaces. */
export function latin1(text: string): string {
  return text
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, '-')
    .replace(/…/g, '...')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[^ -~ -ÿ]/g, '?')
}

function pdfString(text: string): string {
  return `(${latin1(text).replace(/[\\()]/g, (c) => `\\${c}`)})`
}

export function wrap(text: string, size: number, width: number, bold = false): string[] {
  const lines: string[] = []
  for (const paragraph of latin1(text).split(/\r?\n/)) {
    let line = ''
    for (let word of paragraph.split(/ +/)) {
      // A word wider than the line (a long URL or class name) is cut where it fits.
      while (textWidth(word, size, bold) > width) {
        let cut = word.length - 1
        while (cut > 1 && textWidth(word.slice(0, cut), size, bold) > width) cut--
        if (line) {
          lines.push(line)
          line = ''
        }
        lines.push(word.slice(0, cut))
        word = word.slice(cut)
      }
      const next = line ? `${line} ${word}` : word
      if (line && textWidth(next, size, bold) > width) {
        lines.push(line)
        line = word
      } else line = next
    }
    lines.push(line)
  }
  return lines
}

export class PdfDocument {
  private pages: string[][] = [[]]
  private y = PAGE.h - PAGE.margin
  private image: Image | null = null
  private readonly footer: string

  constructor(footer: string, logo?: Logo | null) {
    this.footer = footer
    if (logo) this.image = readImage(logo.bytes)
  }

  get width(): number {
    return PAGE.w - PAGE.margin * 2
  }

  private ops(): string[] {
    return this.pages[this.pages.length - 1]!
  }

  private ensure(height: number): void {
    if (this.y - height >= PAGE.margin + 10) return
    this.pages.push([])
    this.y = PAGE.h - PAGE.margin
  }

  space(points: number): void {
    this.y -= points
  }

  /** Wrapped text at `size`, starting `indent` points in. */
  text(text: string, options: { size?: number; bold?: boolean; color?: Rgb; indent?: number; gap?: number } = {}): void {
    const size = options.size ?? 10.5
    const lead = size * 1.35
    const x = PAGE.margin + (options.indent ?? 0)
    const [r, g, b] = options.color ?? [0.1, 0.1, 0.12]
    for (const line of wrap(text, size, this.width - (options.indent ?? 0), options.bold)) {
      this.ensure(lead)
      this.y -= lead
      if (line) this.ops().push(`BT /${options.bold ? 'F2' : 'F1'} ${size} Tf ${r} ${g} ${b} rg ${x.toFixed(2)} ${this.y.toFixed(2)} Td ${pdfString(line)} Tj ET`)
    }
    this.y -= options.gap ?? 0
  }

  /** A filled rounded-less label, used for severity. Returns nothing; the badge sits on the current line. */
  badge(label: string, color: Rgb, indent = 0): void {
    const size = 8.5
    const w = textWidth(label, size, true) + 10
    this.ensure(18)
    const x = PAGE.margin + indent
    const [r, g, b] = color
    this.ops().push(`${r} ${g} ${b} rg ${x.toFixed(2)} ${(this.y - 13).toFixed(2)} ${w.toFixed(2)} 13 re f`)
    this.ops().push(`BT /F2 ${size} Tf 1 1 1 rg ${(x + 5).toFixed(2)} ${(this.y - 10).toFixed(2)} Td ${pdfString(label)} Tj ET`)
    this.y -= 18
  }

  rule(color: Rgb = [0.82, 0.84, 0.87]): void {
    this.ensure(8)
    this.y -= 4
    const [r, g, b] = color
    this.ops().push(`${r} ${g} ${b} RG 0.6 w ${PAGE.margin} ${this.y.toFixed(2)} m ${(PAGE.w - PAGE.margin).toFixed(2)} ${this.y.toFixed(2)} l S`)
    this.y -= 4
  }

  /** The logo at the top of the first page, scaled to at most 150 x 48 points. */
  placeLogo(): void {
    if (!this.image) return
    const scale = Math.min(150 / this.image.width, 48 / this.image.height, 1)
    const w = this.image.width * scale
    const h = this.image.height * scale
    this.y -= h
    this.ops().push(`q ${w.toFixed(2)} 0 0 ${h.toFixed(2)} ${PAGE.margin} ${this.y.toFixed(2)} cm /Im1 Do Q`)
    this.y -= 8
  }

  build(): Buffer {
    const objects: Buffer[] = []
    const add = (body: Buffer | string): number => {
      objects.push(Buffer.isBuffer(body) ? body : Buffer.from(body, 'latin1'))
      return objects.length
    }
    const catalog = add('')
    const pagesId = add('')
    const f1 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>')
    const f2 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>')
    let imageId = 0
    if (this.image) {
      const smask = this.image.hasMask ? objects.length + 2 : null
      const parts = this.image.objects(objects.length + 1, smask)
      for (const part of parts) add(part)
      imageId = objects.length - parts.length + 1
    }
    const kids: number[] = []
    this.pages.forEach((ops, index) => {
      const footer = `${this.footer}  |  Page ${index + 1} of ${this.pages.length}`
      const footerOp = `BT /F1 8 Tf 0.45 0.47 0.5 rg ${PAGE.margin} 30 Td ${pdfString(footer)} Tj ET`
      const content = Buffer.from([...ops, footerOp].join('\n'), 'latin1')
      const stream = add(Buffer.concat([Buffer.from(`<< /Length ${content.length} >>\nstream\n`, 'latin1'), content, Buffer.from('\nendstream', 'latin1')]))
      const resources = `<< /Font << /F1 ${f1} 0 R /F2 ${f2} 0 R >>${imageId ? ` /XObject << /Im1 ${imageId} 0 R >>` : ''} >>`
      kids.push(add(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${PAGE.w} ${PAGE.h}] /Resources ${resources} /Contents ${stream} 0 R >>`))
    })
    objects[catalog - 1] = Buffer.from(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`, 'latin1')
    objects[pagesId - 1] = Buffer.from(`<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`, 'latin1')

    const out: Buffer[] = [Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1')]
    const offsets: number[] = []
    let length = out[0]!.length
    objects.forEach((body, i) => {
      offsets.push(length)
      const chunk = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`, 'latin1'), body, Buffer.from('\nendobj\n', 'latin1')])
      out.push(chunk)
      length += chunk.length
    })
    const xref = [`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`, ...offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`)].join('')
    out.push(Buffer.from(`${xref}trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${length}\n%%EOF\n`, 'latin1'))
    return Buffer.concat(out)
  }
}

// --- logo ---------------------------------------------------------------------------------------

function stream(dict: string, data: Buffer): Buffer {
  return Buffer.concat([Buffer.from(`<< ${dict} /Length ${data.length} >>\nstream\n`, 'latin1'), data, Buffer.from('\nendstream', 'latin1')])
}

export function readImage(bytes: Buffer): Image {
  if (bytes.length > 4 && bytes[0] === 0xff && bytes[1] === 0xd8) return readJpeg(bytes)
  if (bytes.length > 8 && bytes.toString('latin1', 1, 4) === 'PNG') return readPng(bytes)
  throw new Error('The logo must be a JPEG or a PNG.')
}

function readJpeg(bytes: Buffer): Image {
  let at = 2
  while (at + 9 < bytes.length) {
    if (bytes[at] !== 0xff) {
      at++
      continue
    }
    const marker = bytes[at + 1]!
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      const height = bytes.readUInt16BE(at + 5)
      const width = bytes.readUInt16BE(at + 7)
      const components = bytes[at + 9]!
      if (marker !== 0xc0 && marker !== 0xc1) throw new Error('The logo JPEG is progressive; save it as a baseline JPEG or a PNG.')
      const space = components === 1 ? '/DeviceGray' : components === 3 ? '/DeviceRGB' : '/DeviceCMYK'
      return {
        name: 'Im1',
        width,
        height,
        hasMask: false,
        objects: () => [stream(`/Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace ${space} /BitsPerComponent 8 /Filter /DCTDecode`, bytes)],
      }
    }
    at += 2 + bytes.readUInt16BE(at + 2)
  }
  throw new Error('The logo is not a readable JPEG.')
}

function readPng(bytes: Buffer): Image {
  if (bytes.toString('latin1', 0, 8) !== '\x89PNG\r\n\x1a\n') throw new Error('The logo is not a readable PNG.')
  let width = 0
  let height = 0
  let depth = 0
  let type = 0
  let interlace = 0
  const data: Buffer[] = []
  for (let at = 8; at + 12 <= bytes.length; ) {
    const size = bytes.readUInt32BE(at)
    const name = bytes.toString('latin1', at + 4, at + 8)
    const body = bytes.subarray(at + 8, at + 8 + size)
    if (name === 'IHDR') {
      width = body.readUInt32BE(0)
      height = body.readUInt32BE(4)
      depth = body[8]!
      type = body[9]!
      interlace = body[12]!
    } else if (name === 'IDAT') data.push(body)
    else if (name === 'IEND') break
    at += 12 + size
  }
  if (!width || !height || !data.length) throw new Error('The logo is not a readable PNG.')
  if (depth !== 8 || interlace !== 0 || ![0, 2, 4, 6].includes(type)) {
    throw new Error('The logo PNG must be 8 bits per channel, not interlaced, with no palette. Save it as a standard RGB PNG or a JPEG.')
  }
  const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[type as 0 | 2 | 4 | 6]
  const raw = unfilter(inflateSync(Buffer.concat(data)), width, height, channels)
  const colorChannels = type === 4 ? 1 : type === 6 ? 3 : channels
  const hasMask = type === 4 || type === 6
  const color = Buffer.alloc(width * height * colorChannels)
  const alpha = hasMask ? Buffer.alloc(width * height) : null
  for (let i = 0; i < width * height; i++) {
    for (let c = 0; c < colorChannels; c++) color[i * colorChannels + c] = raw[i * channels + c]!
    if (alpha) alpha[i] = raw[i * channels + colorChannels]!
  }
  const space = colorChannels === 1 ? '/DeviceGray' : '/DeviceRGB'
  return {
    name: 'Im1',
    width,
    height,
    hasMask,
    objects: (_id, smaskId) => {
      const main = stream(
        `/Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace ${space} /BitsPerComponent 8 /Filter /FlateDecode${smaskId ? ` /SMask ${smaskId} 0 R` : ''}`,
        deflateSync(color),
      )
      return alpha
        ? [main, stream(`/Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode`, deflateSync(alpha))]
        : [main]
    },
  }
}

/** Undo PNG's per-row filters. */
function unfilter(data: Buffer, width: number, height: number, channels: number): Buffer {
  const stride = width * channels
  if (data.length < (stride + 1) * height) throw new Error('The logo PNG is truncated.')
  const out = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y++) {
    const filter = data[y * (stride + 1)]!
    for (let x = 0; x < stride; x++) {
      const value = data[y * (stride + 1) + 1 + x]!
      const left = x >= channels ? out[y * stride + x - channels]! : 0
      const up = y ? out[(y - 1) * stride + x]! : 0
      const upLeft = y && x >= channels ? out[(y - 1) * stride + x - channels]! : 0
      let add = 0
      if (filter === 1) add = left
      else if (filter === 2) add = up
      else if (filter === 3) add = (left + up) >> 1
      else if (filter === 4) {
        const p = left + up - upLeft
        const pa = Math.abs(p - left)
        const pb = Math.abs(p - up)
        const pc = Math.abs(p - upLeft)
        add = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft
      } else if (filter !== 0) throw new Error('The logo PNG uses an unknown filter.')
      out[y * stride + x] = (value + add) & 0xff
    }
  }
  return out
}
