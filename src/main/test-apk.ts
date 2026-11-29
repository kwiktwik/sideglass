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
