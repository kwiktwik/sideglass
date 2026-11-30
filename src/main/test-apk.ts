/** Test helper: a stored (uncompressed) zip, enough for an APK the facts reader can open. */
export function storedZip(files: { name: string; data: string | Buffer }[]): Buffer {
  const parts = files.map((file) => {
    const body = typeof file.data === 'string' ? Buffer.from(file.data) : file.data
    const name = Buffer.from(file.name)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(body.length, 22)
    local.writeUInt16LE(name.length, 26)
    return { local: Buffer.concat([local, name, body]), name, size: body.length }
  })
  let offset = 0
  const central = parts.map((part) => {
    const header = Buffer.alloc(46)
    header.writeUInt32LE(0x02014b50, 0)
    header.writeUInt32LE(part.size, 20)
    header.writeUInt32LE(part.size, 24)
    header.writeUInt16LE(part.name.length, 28)
    header.writeUInt32LE(offset, 42)
    offset += part.local.length
    return Buffer.concat([header, part.name])
  })
  const directory = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(parts.length, 8)
  end.writeUInt16LE(parts.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...parts.map((part) => part.local), directory, end])
}

/** Test helper: a dex file with only a header and a string table, which is all dexStrings reads. */
export function dex(strings: string[]): Buffer {
  const header = Buffer.alloc(0x70)
  header.write('dex\n035\0', 0, 'latin1')
  const ids = Buffer.alloc(strings.length * 4)
  const data: Buffer[] = []
  let at = 0x70 + ids.length
  strings.forEach((value, i) => {
    ids.writeUInt32LE(at, i * 4)
    // Plain UTF-8 equals MUTF-8 for these test strings (no NUL, nothing outside the BMP).
    const bytes = Buffer.concat([Buffer.from([value.length]), Buffer.from(value, 'utf8'), Buffer.from([0])])
    data.push(bytes)
    at += bytes.length
  })
  header.writeUInt32LE(strings.length, 0x38)
  header.writeUInt32LE(0x70, 0x3c)
  return Buffer.concat([header, ids, ...data])
}

const ANDROID = 'http://schemas.android.com/apk/res/android'
const ids: Record<string, number> = { label: 0x01010001, name: 0x01010003, authorities: 0x01010018, permission: 0x01010006, exported: 0x01010010, debuggable: 0x0101000f, allowBackup: 0x01010280, usesCleartextTraffic: 0x010104ec }
/** A string, a reference to a resource, a boolean (android:exported) or an integer (android:protectionLevel). */
export type ManifestValue = string | { ref: number; raw?: string } | boolean | number
export type ManifestElement = [string, Record<string, ManifestValue>, ManifestElement[]]

/** Test helper: a small binary manifest, laid out the way aapt2 writes one (UTF-8 pool, resource map first). */
export function binaryManifest(root: ManifestElement): Buffer {
  const attrNames = Object.keys(ids)
  const strings = [...attrNames, ANDROID, 'android', 'package']
  const at = (s: string) => (strings.includes(s) ? strings.indexOf(s) : strings.push(s) - 1)
  const chunk = (type: number, headerSize: number, body: Buffer) => {
    const h = Buffer.alloc(8)
    h.writeUInt16LE(type, 0)
    h.writeUInt16LE(headerSize, 2)
    h.writeUInt32LE(8 + body.length, 4)
    return Buffer.concat([h, body])
  }
  const nodes: Buffer[] = []
  const walk = ([name, attrs, children]: ManifestElement) => {
    const list = Object.entries(attrs).map(([k, v]) => {
      const a = Buffer.alloc(20)
      a.writeUInt32LE(k === 'package' ? 0xffffffff : at(ANDROID), 0)
      a.writeUInt32LE(at(k), 4)
      const str = typeof v === 'string'
      const raw = str ? v : typeof v === 'object' ? v.raw : undefined
      a.writeUInt32LE(raw ? at(raw) : 0xffffffff, 8)
      a.writeUInt16LE(8, 12)
      if (typeof v === 'boolean') {
        a[15] = 0x12
        a.writeUInt32LE(v ? 0xffffffff : 0, 16)
      } else if (typeof v === 'number') {
        a[15] = 0x10
        a.writeUInt32LE(v, 16)
      } else {
        a[15] = str ? 3 : 1
        a.writeUInt32LE(str ? at(v) : v.ref, 16)
      }
      return a
    })
    const ext = Buffer.alloc(28)
    ext.writeUInt32LE(0xffffffff, 4) // comment
    ext.writeUInt32LE(0xffffffff, 8) // ns
    ext.writeUInt32LE(at(name), 12)
    ext.writeUInt16LE(20, 16)
    ext.writeUInt16LE(20, 18)
    ext.writeUInt16LE(list.length, 20)
    nodes.push(chunk(0x0102, 16, Buffer.concat([ext, ...list])))
    children.forEach(walk)
    const end = Buffer.alloc(16)
    end.writeUInt32LE(0xffffffff, 4)
    end.writeUInt32LE(0xffffffff, 8)
    end.writeUInt32LE(at(name), 12)
    nodes.push(chunk(0x0103, 16, end))
  }
  walk(root)
  const data: Buffer[] = []
  const offsets = Buffer.alloc(strings.length * 4)
  let size = 0
  strings.forEach((s, i) => {
    offsets.writeUInt32LE(size, i * 4)
    const b = Buffer.concat([Buffer.from([s.length, Buffer.byteLength(s)]), Buffer.from(s), Buffer.from([0])])
    data.push(b)
    size += b.length
  })
  data.push(Buffer.alloc((4 - (size % 4)) % 4))
  const head = Buffer.alloc(20)
  head.writeUInt32LE(strings.length, 0)
  head.writeUInt32LE(0x100, 8)
  head.writeUInt32LE(28 + offsets.length, 12)
  const pool = chunk(0x0001, 28, Buffer.concat([head, offsets, ...data]))
  const map = Buffer.alloc(attrNames.length * 4)
  attrNames.forEach((n, i) => map.writeUInt32LE(ids[n], i * 4))
  return chunk(0x0003, 8, Buffer.concat([pool, chunk(0x0180, 8, map), ...nodes]))
}
