import { createHash, X509Certificate } from 'node:crypto'
import { open } from 'node:fs/promises'
import { openZipFile } from './clone/zip'

/**
 * Who signed an APK: the signature schemes present, each signer's certificate, and the v3 key-rotation
 * lineage. Read from the APK Signing Block (v2, v3, v3.1) and the META-INF PKCS#7 files (v1), with the
 * same field names apksigner and REA's inspect_apk_signature print. Certificates are read, not verified:
 * a report never says a signature is valid. `apksigner verify` does that.
 */

export type SignatureScheme = 'v1' | 'v2' | 'v3' | 'v3.1'

export interface CertificateInfo {
  subject: string
  issuer: string
  serialNumber: string
  /** ISO dates. */
  validFrom: string
  validTo: string
  /** Lowercase hex of the DER certificate, as apksigner prints them. */
  sha256: string
  sha1: string
  md5: string
  /** e.g. `RSA 2048`, `EC prime256v1`. */
  publicKey: string
  /** The Android debug key (CN=Android Debug). Such a build is not a store release. */
  debug: boolean
}

export interface Signer {
  scheme: SignatureScheme
  /** The signing certificate first, then any chain the signer included. */
  certificates: CertificateInfo[]
  /** Signature algorithms named in the block, e.g. `RSA PKCS#1 v1.5 SHA-256`. Empty for v1. */
  algorithms: string[]
  /** v3 and v3.1: the platform versions this signer covers. */
  minSdk?: number
  maxSdk?: number
}

export interface LineageEntry {
  certificate: CertificateInfo
  /** What the newer key still lets this one do, e.g. `installed-data`, `shared-uid`. Empty for the newest key. */
  capabilities: string[]
}

export interface ApkSignature {
  /** Schemes found, oldest first. Empty for an unsigned APK. */
  schemes: SignatureScheme[]
  signers: Signer[]
  /** The certificate Android checks on a current phone: v3.1, else v3, else v2, else v1. */
  current: CertificateInfo | null
  /** Key rotation, oldest key first. Empty when the app never rotated its key. */
  lineage: LineageEntry[]
  /** Parts that could not be read. The rest of the report still stands. */
  warnings: string[]
}

const SIG_BLOCK_MAGIC = 'APK Sig Block 42'
const V2_ID = 0x7109871a
const V3_ID = 0xf05368c0
const V31_ID = 0x1b93ad61
const PROOF_OF_ROTATION = 0x3ba06f8c

const ALGORITHMS: Record<number, string> = {
  0x0101: 'RSASSA-PSS SHA-256',
  0x0102: 'RSASSA-PSS SHA-512',
  0x0103: 'RSA PKCS#1 v1.5 SHA-256',
  0x0104: 'RSA PKCS#1 v1.5 SHA-512',
  0x0201: 'ECDSA SHA-256',
  0x0202: 'ECDSA SHA-512',
  0x0301: 'DSA SHA-256',
  0x0421: 'verity RSA PKCS#1 v1.5 SHA-256',
  0x0423: 'verity ECDSA SHA-256',
  0x0425: 'verity DSA SHA-256',
}

/** SigningCertificateLineage flags, by bit. */
const CAPABILITIES: [number, string][] = [
  [1, 'installed-data'],
  [2, 'shared-uid'],
  [4, 'permission'],
  [8, 'rollback'],
  [16, 'auth'],
]

/** Signature, chain and lineage of one APK file. Reads the central directory, the signing block and META-INF only. */
export async function readApkSignature(path: string): Promise<ApkSignature> {
  const warnings: string[] = []
  const signers: Signer[] = []
  let lineage: LineageEntry[] = []
  const zip = await openZipFile(path)
  try {
    const block = await readSigningBlock(path, zip.directoryOffset)
    if (block) {
      const parsed = parseSigningBlock(block)
      signers.push(...parsed.signers)
      lineage = parsed.lineage
      warnings.push(...parsed.warnings)
    }
    for (const name of zip.names.filter((entry) => /^META-INF\/[^/]+\.(RSA|DSA|EC)$/i.test(entry))) {
      try {
        const der = await zip.read(name)
        const certificates = der ? pkcs7Certificates(der).map(certificateInfo) : []
        if (certificates.length) signers.push({ scheme: 'v1', certificates, algorithms: [] })
      } catch (error) {
        warnings.push(`${name}: ${(error as Error).message}`)
      }
    }
  } finally {
    await zip.close()
  }
  return summarize(signers, lineage, warnings)
}

function summarize(signers: Signer[], lineage: LineageEntry[], warnings: string[]): ApkSignature {
  const order: SignatureScheme[] = ['v1', 'v2', 'v3', 'v3.1']
  signers.sort((a, b) => order.indexOf(a.scheme) - order.indexOf(b.scheme))
  const schemes = order.filter((scheme) => signers.some((signer) => signer.scheme === scheme))
  const newest = [...signers].reverse().find((signer) => signer.certificates.length)
  return { schemes, signers, current: newest?.certificates[0] ?? null, lineage, warnings }
}

/** The APK Signing Block that sits right before the central directory, or null when there is none (v1 only or unsigned). */
async function readSigningBlock(path: string, directoryOffset: number): Promise<Buffer | null> {
  if (directoryOffset < 32) return null
  const handle = await open(path, 'r')
  try {
    const footer = Buffer.alloc(24)
    await handle.read(footer, 0, 24, directoryOffset - 24)
    if (footer.toString('latin1', 8, 24) !== SIG_BLOCK_MAGIC) return null
    const size = Number(footer.readBigUInt64LE(0))
    const start = directoryOffset - size - 8
    if (start < 0 || size < 24 || size > 64 * 1024 * 1024) throw new Error('APK Signing Block has a broken size')
    const block = Buffer.alloc(size + 8)
    await handle.read(block, 0, block.length, start)
    if (Number(block.readBigUInt64LE(0)) !== size) throw new Error('APK Signing Block sizes disagree')
    return block
  } finally {
    await handle.close()
  }
}

/** v2, v3 and v3.1 signers, and the v3 rotation lineage, from a whole signing block (both size fields included). */
export function parseSigningBlock(block: Buffer): { signers: Signer[]; lineage: LineageEntry[]; warnings: string[] } {
  const signers: Signer[] = []
  const warnings: string[] = []
  let lineage: LineageEntry[] = []
  let lineageFrom: SignatureScheme | null = null
  let at = 8
  const end = block.length - 24
  while (at + 12 <= end) {
    const length = Number(block.readBigUInt64LE(at))
    if (length < 4 || at + 8 + length > end) {
      warnings.push('APK Signing Block: a broken entry, the rest was skipped')
      break
    }
    const id = block.readUInt32LE(at + 8)
    const value = block.subarray(at + 12, at + 8 + length)
    at += 8 + length
    const scheme: SignatureScheme | null = id === V2_ID ? 'v2' : id === V3_ID ? 'v3' : id === V31_ID ? 'v3.1' : null
    if (!scheme) continue
    try {
      // The block value is a length-prefixed sequence of length-prefixed signers.
      for (const raw of sequence(new Reader(value).prefixed())) {
        const signer = parseSigner(raw, scheme)
        signers.push(signer.signer)
        // v3.1 holds the rotated key for newer phones, so its lineage is the newest.
        if (signer.lineage.length && (lineageFrom === null || scheme === 'v3.1')) {
          lineage = signer.lineage
          lineageFrom = scheme
        }
      }
    } catch (error) {
      warnings.push(`${scheme} signature: ${(error as Error).message}`)
    }
  }
  return { signers, lineage, warnings }
}

function parseSigner(raw: Buffer, scheme: SignatureScheme): { signer: Signer; lineage: LineageEntry[] } {
  const v3 = scheme !== 'v2'
  const reader = new Reader(raw)
  const signedData = new Reader(reader.prefixed())
  const signer: Signer = { scheme, certificates: [], algorithms: [] }
  if (v3) {
    signer.minSdk = reader.u32()
    signer.maxSdk = reader.u32()
  }
  for (const item of sequence(reader.prefixed())) {
    const alg = item.readUInt32LE(0)
    signer.algorithms.push(ALGORITHMS[alg] ?? `0x${alg.toString(16).padStart(4, '0')}`)
  }
  signedData.prefixed() // digests
  signer.certificates = sequence(signedData.prefixed()).map(certificateInfo)
  let lineage: LineageEntry[] = []
  if (v3) {
    signedData.u32() // min sdk, repeated inside the signed part
    signedData.u32() // max sdk
    for (const attribute of sequence(signedData.prefixed())) {
      if (attribute.length >= 4 && attribute.readUInt32LE(0) === PROOF_OF_ROTATION) lineage = parseLineage(attribute.subarray(4))
    }
  }
  return { signer, lineage }
}

/** apksigner's SigningCertificateLineage: a version, then one node per key, oldest first. */
export function parseLineage(value: Buffer): LineageEntry[] {
  const reader = new Reader(value)
  const version = reader.u32()
  if (version !== 1) throw new Error(`rotation lineage version ${version} is not supported`)
  const entries: LineageEntry[] = []
  for (const node of sequence(value.subarray(4))) {
    const nodeReader = new Reader(node)
    const signed = new Reader(nodeReader.prefixed())
    const flags = nodeReader.u32()
    const certificate = certificateInfo(signed.prefixed())
    entries.push({ certificate, capabilities: CAPABILITIES.filter(([bit]) => flags & bit).map(([, name]) => name) })
  }
  // The newest key holds every capability by definition. apksigner leaves its flags set; the report lists none.
  if (entries.length) entries[entries.length - 1].capabilities = []
  return entries
}

class Reader {
  private at = 0
  constructor(private readonly buf: Buffer) {}
  u32(): number {
    if (this.at + 4 > this.buf.length) throw new Error('truncated')
    const value = this.buf.readUInt32LE(this.at)
    this.at += 4
    return value
  }
  prefixed(): Buffer {
    const length = this.u32()
    if (this.at + length > this.buf.length) throw new Error('truncated')
    const value = this.buf.subarray(this.at, this.at + length)
    this.at += length
    return value
  }
  get remaining(): number {
    return this.buf.length - this.at
  }
}

/** A run of uint32-length-prefixed items, as every list in the signing block is written. */
function sequence(buf: Buffer): Buffer[] {
  const reader = new Reader(buf)
  const items: Buffer[] = []
  while (reader.remaining > 0) items.push(reader.prefixed())
  return items
}

interface Tlv {
  tag: number
  /** First byte of the header. */
  at: number
  /** First byte of the content. */
  start: number
  end: number
}

function tlv(buf: Buffer, at: number): Tlv {
  if (at + 2 > buf.length) throw new Error('truncated DER')
  const tag = buf[at]
  let length = buf[at + 1]
  let start = at + 2
  if (length === 0x80) throw new Error('indefinite-length (BER) PKCS#7 is not supported')
  if (length & 0x80) {
    const bytes = length & 0x7f
    if (bytes > 4 || start + bytes > buf.length) throw new Error('broken DER length')
    length = 0
    for (let i = 0; i < bytes; i++) length = length * 256 + buf[start + i]
    start += bytes
  }
  if (start + length > buf.length) throw new Error('truncated DER')
  return { tag, at, start, end: start + length }
}

function children(buf: Buffer, parent: Tlv): Tlv[] {
  const list: Tlv[] = []
  for (let at = parent.start; at < parent.end; ) {
    const child = tlv(buf, at)
    list.push(child)
    at = child.end
  }
  return list
}

/** Certificates (DER) in a v1 signature file: PKCS#7 ContentInfo → SignedData → [0] certificates. */
export function pkcs7Certificates(der: Buffer): Buffer[] {
  const info = tlv(der, 0)
  const content = children(der, info).find((child) => child.tag === 0xa0)
  if (!content) throw new Error('not a PKCS#7 SignedData file')
  const signedData = children(der, content)[0]
  if (!signedData || signedData.tag !== 0x30) throw new Error('not a PKCS#7 SignedData file')
  const certs = children(der, signedData).find((child) => child.tag === 0xa0)
  if (!certs) return []
  return children(der, certs).filter((child) => child.tag === 0x30).map((child) => Buffer.from(der.subarray(child.at, child.end)))
}

/** The fields a signature report shows for one DER certificate. */
export function certificateInfo(der: Buffer): CertificateInfo {
  const cert = new X509Certificate(der)
  const hash = (algorithm: string) => createHash(algorithm).update(der).digest('hex')
  const key = cert.publicKey
  const details = key.asymmetricKeyDetails ?? {}
  const type = (key.asymmetricKeyType ?? 'unknown').toUpperCase()
  const size = details.modulusLength ?? details.namedCurve ?? ''
  const subject = dn(cert.subject)
  return {
    subject,
    issuer: dn(cert.issuer),
    serialNumber: cert.serialNumber.toLowerCase(),
    validFrom: isoDate(cert.validFrom),
    validTo: isoDate(cert.validTo),
    sha256: hash('sha256'),
    sha1: hash('sha1'),
    md5: hash('md5'),
    publicKey: `${type}${size ? ` ${size}` : ''}`,
    debug: /(^|, )CN=Android Debug(,|$)/.test(subject),
  }
}

/** Node prints a name one attribute per line. */
function dn(value: string): string {
  return value.split('\n').filter(Boolean).join(', ')
}

function isoDate(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toISOString()
}
