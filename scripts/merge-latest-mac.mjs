// Merge the latest-mac.yml files written by the arm64 and x64 release builds into one.
// Each build lists only its own zip and dmg; electron-updater needs both arches in `files`
// (it picks the entry whose name says arm64 on Apple silicon). The first file's top-level
// fields (version, path, sha512, releaseDate) are kept.
//
//   node scripts/merge-latest-mac.mjs out.yml arm64/latest-mac.yml x64/latest-mac.yml
import { readFileSync, writeFileSync } from 'node:fs'

const [out, ...inputs] = process.argv.slice(2)
if (!out || inputs.length < 2) {
  console.error('usage: merge-latest-mac.mjs <out.yml> <latest-mac.yml> <latest-mac.yml>...')
  process.exit(2)
}

/** Split electron-builder's latest-mac.yml into its `files:` entries and the other lines. */
function parse(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const start = lines.indexOf('files:')
  if (start < 0) throw new Error('no files: list')
  let end = start + 1
  while (end < lines.length && /^\s/.test(lines[end])) end++
  const entries = []
  for (const line of lines.slice(start + 1, end)) {
    if (/^\s*- /.test(line)) entries.push([line])
    else if (entries.length) entries[entries.length - 1].push(line)
  }
  const version = /^version: (.+)$/m.exec(text)?.[1]
  return { version, head: lines.slice(0, start), entries, tail: lines.slice(end) }
}

const parsed = inputs.map((file) => parse(readFileSync(file, 'utf8')))
const versions = new Set(parsed.map((p) => p.version))
if (versions.size !== 1) throw new Error(`latest-mac.yml versions differ: ${[...versions].join(', ')}`)
const seen = new Set()
const entries = []
for (const p of parsed) {
  for (const entry of p.entries) {
    const url = /url: (.+)$/.exec(entry[0])?.[1]
    if (url && seen.has(url)) continue
    if (url) seen.add(url)
    entries.push(...entry)
  }
}
const [first] = parsed
writeFileSync(out, [...first.head, 'files:', ...entries, ...first.tail].join('\n'))
console.log(`latest-mac.yml: ${seen.size} files (${[...seen].join(', ')})`)
