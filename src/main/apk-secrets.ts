import { openZipFile } from './clone/zip'
import { dexStrings, resourceStrings } from './string-tables'
import { mask, type SecretHit, type Severity } from './reports'

/**
 * Secret-shaped strings in an APK: cloud keys, payment secrets, tokens, private keys. Reads the
 * dex and resource string tables and small text assets, the same files the app profile reads.
 * Only a masked sample leaves this module, so the report cannot leak the credential it warns about.
 */

interface Pattern {
  kind: string
  severity: Severity
  re: RegExp
}

// Public identifiers (a Razorpay key id, a Firebase API key) are rated low: they must be restricted, not removed.
const PATTERNS: Pattern[] = [
  { kind: 'AWS access key ID', severity: 'high', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { kind: 'private key', severity: 'high', re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/ },
  { kind: 'Stripe secret key', severity: 'high', re: /\b[sr]k_live_[0-9A-Za-z]{20,}\b/ },
  { kind: 'Slack token', severity: 'high', re: /\bxox[abprs]-[0-9A-Za-z-]{10,}\b/ },
  { kind: 'GitHub token', severity: 'high', re: /\bgh[pousr]_[0-9A-Za-z]{36,}\b/ },
  { kind: 'JSON Web Token', severity: 'medium', re: /\beyJ[0-9A-Za-z_-]{10,}\.eyJ[0-9A-Za-z_-]{10,}\.[0-9A-Za-z_-]{10,}\b/ },
  { kind: 'password in a string', severity: 'medium', re: /\b(?:password|passwd|secret|client_secret|api_secret|private_key)["']?\s*[:=]\s*["']?[^\s"'<>]{8,}/i },
  { kind: 'Razorpay key ID', severity: 'low', re: /\brzp_live_[0-9A-Za-z]{14,}\b/ },
  { kind: 'Google API key', severity: 'low', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
]

/** Placeholder values that match a pattern but are not credentials. */
const PLACEHOLDER = /(?:xxxx|your[_-]?|example|changeme|placeholder|<[^>]+>|\*{4,}|\$\{|%s|\{\{)/i

const MAX_ASSET = 1_000_000
const MAX_SNAPSHOT = 150_000_000
const MAX_STRING = 4000
const TEXT_ASSET = /\.(?:json|properties|xml|txt|js|html|env|cfg|conf|ini|yml|yaml|pem|plist)$/i

/** Secret-shaped values in a list of strings, one hit per distinct value. */
export function findSecrets(strings: Iterable<string>, file: string, seen = new Set<string>()): SecretHit[] {
  const hits: SecretHit[] = []
  for (const text of strings) {
    if (text.length < 12 || text.length > MAX_STRING) continue
    for (const pattern of PATTERNS) {
      const found = pattern.re.exec(text)
      if (!found) continue
      const value = found[0]
      if (PLACEHOLDER.test(value) || seen.has(value)) continue
      seen.add(value)
      // A private key header has no value worth masking; name the header only.
      const sample = pattern.kind === 'private key' ? 'PEM header' : mask(value.replace(/^[^:=]*[:=]\s*["']?/, ''))
      hits.push({ kind: pattern.kind, severity: pattern.severity, sample, file })
      break
    }
  }
  return hits
}

/** Scan every dex file, resources.arsc and small text asset in an APK set. */
export async function scanApkSecrets(paths: string[]): Promise<SecretHit[]> {
  const seen = new Set<string>()
  const out: SecretHit[] = []
  for (const path of paths) {
    const zip = await openZipFile(path)
    try {
      for (const name of zip.names) {
        const file = name.split('/').pop() ?? name
        let strings: string[] = []
        if (/^classes\d*\.dex$/.test(name)) {
          const bytes = await zip.read(name)
          if (bytes) strings = dexStrings(bytes)
        } else if (name === 'resources.arsc' || /^(?:AndroidManifest\.xml|res\/(?!raw\/).+\.xml)$/.test(name)) {
          const bytes = await zip.read(name)
          if (bytes) strings = resourceStrings(bytes)
        } else if (/^lib\/[^/]+\/libapp\.so$/.test(name)) {
          // A Flutter app's strings live in its AOT snapshot, not in dex.
          const bytes = await zip.read(name)
          if (bytes && bytes.length <= MAX_SNAPSHOT) strings = bytes.toString('latin1').match(/[\x20-\x7e]{12,4000}/g) ?? []
        } else if (/^(?:assets|res\/raw)\//.test(name) && TEXT_ASSET.test(name)) {
          const bytes = await zip.read(name)
          if (bytes && bytes.length <= MAX_ASSET) strings = bytes.toString('utf8').split(/\r?\n/)
        }
        if (strings.length) out.push(...findSecrets(strings, name.includes('/') ? name : file, seen))
      }
    } finally {
      await zip.close()
    }
  }
  return out
}
