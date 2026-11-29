/**
 * The string tables inside an APK: a dex file's string_ids, and the string pool of resources.arsc
 * or a compiled XML file. Reading the tables instead of the raw bytes keeps code and binary noise
 * out of the "strings" a version diff compares. Every reader returns [] for input it does not
 * understand, so the caller can fall back to a text scan.
 */

const MAX_STRINGS = 500_000

/** Every string in a dex file's string table, in table order. */
export function dexStrings(buf: Buffer): string[] {
  if (buf.length < 0x70 || buf.toString('latin1', 0, 4) !== 'dex\n') return []
  const count = buf.readUInt32LE(0x38)
  const idsAt = buf.readUInt32LE(0x3c)
  if (count > MAX_STRINGS || idsAt + count * 4 > buf.length) return []
  const out: string[] = []
  for (let i = 0; i < count; i++) {
    let at = buf.readUInt32LE(idsAt + i * 4)
    if (at >= buf.length) return out
    // utf16_size as uleb128, then MUTF-8 bytes up to a NUL.
    while (at < buf.length && buf[at] & 0x80) at++
    at++
    const end = buf.indexOf(0, at)
    if (end < 0) return out
    out.push(decodeMutf8(buf, at, end))
  }
  return out
}

/** Modified UTF-8: like UTF-8, but NUL is two bytes and a non-BMP character is two encoded surrogates. */
function decodeMutf8(buf: Buffer, start: number, end: number): string {
  let ascii = true
  for (let i = start; i < end; i++) {
    if (buf[i] & 0x80) {
      ascii = false
      break
    }
  }
  if (ascii) return buf.toString('latin1', start, end)
  const units: number[] = []
  for (let i = start; i < end; ) {
    const a = buf[i++]
    if (a < 0x80) units.push(a)
    else if ((a & 0xe0) === 0xc0 && i < end) units.push(((a & 0x1f) << 6) | (buf[i++] & 0x3f))
    else if ((a & 0xf0) === 0xe0 && i + 1 < end) {
      units.push(((a & 0x0f) << 12) | ((buf[i] & 0x3f) << 6) | (buf[i + 1] & 0x3f))
      i += 2
    } else units.push(0xfffd)
  }
  let text = ''
  for (let i = 0; i < units.length; i += 8192) text += String.fromCharCode(...units.slice(i, i + 8192))
  return text
}

const RES_STRING_POOL = 0x0001
const RES_XML = 0x0003
const RES_TABLE = 0x0002
const UTF8_FLAG = 0x100

/** The first string pool of resources.arsc (every string resource value) or of a compiled XML file. */
export function resourceStrings(buf: Buffer): string[] {
  if (buf.length < 8) return []
  const type = buf.readUInt16LE(0)
  if (type !== RES_TABLE && type !== RES_XML) return []
  const headerSize = buf.readUInt16LE(2)
  return stringPool(buf, headerSize)
}

function stringPool(buf: Buffer, chunk: number): string[] {
  if (chunk + 28 > buf.length || buf.readUInt16LE(chunk) !== RES_STRING_POOL) return []
  const headerSize = buf.readUInt16LE(chunk + 2)
  const size = buf.readUInt32LE(chunk + 4)
  const count = buf.readUInt32LE(chunk + 8)
  const flags = buf.readUInt32LE(chunk + 16)
  const stringsStart = buf.readUInt32LE(chunk + 20)
  const end = Math.min(buf.length, chunk + size)
  if (count > MAX_STRINGS || chunk + headerSize + count * 4 > end) return []
  const utf8 = (flags & UTF8_FLAG) !== 0
  const out: string[] = []
  for (let i = 0; i < count; i++) {
    let at = chunk + stringsStart + buf.readUInt32LE(chunk + headerSize + i * 4)
    if (at + 2 > end) return out
    if (utf8) {
      // UTF-16 length, then UTF-8 byte length; each is one byte, or two when the high bit is set.
      at += buf[at] & 0x80 ? 2 : 1
      let length = buf[at]
      if (length & 0x80) length = ((length & 0x7f) << 8) | buf[at + 1]
      at += buf[at] & 0x80 ? 2 : 1
      if (at + length > end) return out
      out.push(buf.toString('utf8', at, at + length))
    } else {
      let length = buf.readUInt16LE(at)
      at += 2
      if (length & 0x8000) {
        length = ((length & 0x7fff) << 16) | buf.readUInt16LE(at)
        at += 2
      }
      if (at + length * 2 > end) return out
      out.push(buf.toString('utf16le', at, at + length * 2))
    }
  }
  return out
}
