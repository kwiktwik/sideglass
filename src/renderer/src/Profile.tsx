import { useState } from 'react'
import type { AppProfile } from '../../shared'
import { componentGuarded, guardText } from '../../main/component-guard'

const SHOWN = 300

/** One page per app: permissions, exported components, deep links, SDKs and signing certificate. */
export function Profile({ focusApp }: { focusApp: string | null }) {
  const [profile, setProfile] = useState<AppProfile | null>(null)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [note, setNote] = useState('')

  const run = async (label: string, work: () => Promise<void>) => {
    setBusy(label)
    setError('')
    setNote('')
    try {
      await work()
    } catch (reason) {
      setError((reason as Error).message)
    } finally {
      setBusy('')
    }
  }

  return (
    <div className="versions scroll">
      <p className="muted">
        Permissions, exported components, deep links, SDKs and who signed the app. Only the APK files are read; nothing leaves this computer.
      </p>
      <div className="toolbar">
        <button
          disabled={!focusApp || Boolean(busy)}
          title={focusApp ? `Read ${focusApp} from the phone` : 'Launch an app first'}
          onClick={() => void run('Reading the installed app…', async () => setProfile(await window.api.profileInstalled(focusApp!)))}
        >
          Profile installed {focusApp ? focusApp.split('.').pop() : 'app'}
        </button>
        <button
          disabled={Boolean(busy)}
          onClick={() =>
            void run('Reading the APK…', async () => {
              const read = await window.api.profileApk()
              if (read) setProfile(read)
            })
          }
        >
          Open APK file…
        </button>
        <button
          disabled={!profile || Boolean(busy)}
          onClick={() =>
            void run('Exporting…', async () => {
              const saved = await window.api.exportProfile(profile!)
              if (saved) setNote(`Saved JSON and Markdown to ${saved.path}`)
            })
          }
        >
          Export JSON + Markdown
        </button>
        {busy && <span className="muted">{busy}</span>}
      </div>
      {note && <p className="muted">{note}</p>}
      {error && <p className="error">{error}</p>}
      {profile ? <ProfileView profile={profile} /> : <p className="empty">Profile the app on the phone, or open an APK file.</p>}
    </div>
  )
}

function ProfileView({ profile }: { profile: AppProfile }) {
  const exported = profile.components.filter((component) => component.exported)
  const sig = profile.signature
  const cert = sig.current
  return (
    <div className="version-diff">
      <h3>
        {profile.app || 'unknown app'} {profile.version}
        {profile.versionCode ? ` (${profile.versionCode})` : ''}
      </h3>
      <p className="muted">
        {profile.source} · min SDK {profile.minSdk ?? '?'}, target {profile.targetSdk ?? '?'}
        {profile.debuggable ? ' · debuggable build' : ''}
      </p>
      <details open>
        <summary>Signing certificate: {sig.schemes.length ? sig.schemes.join(', ') : 'unsigned'}</summary>
        <pre className="body">
          {[
            ...(cert
              ? [
                  `Subject  ${cert.subject}${cert.debug ? '  (Android debug key)' : ''}`,
                  `Issuer   ${cert.issuer}`,
                  `SHA-256  ${cert.sha256}`,
                  `SHA-1    ${cert.sha1}`,
                  `MD5      ${cert.md5}`,
                  `Key      ${cert.publicKey}, serial ${cert.serialNumber}, valid ${cert.validFrom.slice(0, 10)} to ${cert.validTo.slice(0, 10)}`,
                  ...sig.signers
                    .filter((signer) => signer.certificates[0] && signer.certificates[0].sha256 !== cert.sha256)
                    .map((signer) => `${signer.scheme} signed with another certificate: ${signer.certificates[0].sha256}`),
                ]
              : ['No certificate found.']),
            ...(sig.lineage.length
              ? ['', `Key rotation, oldest first:`, ...sig.lineage.map((entry, i) => `${i + 1}. ${entry.certificate.sha256} ${entry.certificate.subject}${entry.capabilities.length ? ` (${entry.capabilities.join(', ')})` : ''}`)]
              : []),
            // Shown with or without a certificate: a broken signing block must not look like an unsigned APK.
            ...profile.splitMismatch.map((file) => `Warning: ${file} is signed with a different certificate`),
            ...sig.warnings.map((warning) => `Warning: ${warning}`),
            ...(cert ? ['', 'Read, not verified. apksigner verify checks the signature itself.'] : []),
          ].join('\n')}
        </pre>
      </details>
      <details open>
        <summary>
          Permissions {profile.permissions.length} ({profile.permissions.filter((p) => p.level === 'dangerous').length} dangerous,{' '}
          {profile.permissions.filter((p) => p.level === 'special').length} special)
        </summary>
        <pre className="body">{profile.permissions.map((p) => `${p.level.padEnd(9)} ${p.name}${p.maxSdk !== undefined ? ` (up to SDK ${p.maxSdk})` : ''}`).join('\n')}</pre>
      </details>
      <details open>
        <summary>
          Exported components {exported.length} of {profile.components.length}
        </summary>
        <table>
          <thead>
            <tr>
              <th>Kind</th>
              <th>Name</th>
              <th>Why</th>
              <th>Permission</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {exported.slice(0, SHOWN).map((component) => (
              <tr key={`${component.kind} ${component.name}`}>
                <td>{component.kind}</td>
                <td>
                  {component.name}
                  {component.authorities ? ` (${component.authorities})` : ''}
                  {component.enabled ? '' : ' (disabled)'}
                </td>
                <td>{component.exportedBy === 'attribute' ? 'android:exported' : component.exportedBy === 'intent-filter' ? 'intent filter' : 'old default'}</td>
                <td>{componentGuarded(component) ? guardText(component) : <strong>none</strong>}</td>
                <td>{component.actions.join(', ')}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
      <details open>
        <summary>Deep links {profile.deepLinks.length}</summary>
        <table>
          <thead>
            <tr>
              <th>URI</th>
              <th>Screen</th>
              <th>Browsable</th>
              <th>autoVerify</th>
            </tr>
          </thead>
          <tbody>
            {profile.deepLinks.slice(0, SHOWN).map((link) => (
              <tr key={`${link.uri} ${link.component}`}>
                <td>{link.uri}</td>
                <td>{link.component}</td>
                <td>{link.browsable ? 'yes' : 'no'}</td>
                <td>{link.autoVerify ? 'yes' : 'no'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
      <details open>
        <summary>SDKs and libraries {profile.sdks.length}</summary>
        <pre className="body">
          {[
            ...profile.sdks.map((sdk) => (sdk.kind === 'sdk' ? `${sdk.name} (${sdk.packages.join(', ')})` : sdk.name)),
            ...(profile.nativeLibraries.length ? ['', `Native: ${profile.nativeLibraries.join(', ')}`] : []),
          ].join('\n')}
        </pre>
      </details>
      <details>
        <summary>All components {profile.components.length}</summary>
        <pre className="body">{profile.components.map((component) => `${component.exported ? 'exported ' : '         '}${component.kind} ${component.name}`).join('\n')}</pre>
      </details>
      {(exported.length > SHOWN || profile.deepLinks.length > SHOWN) && <p className="muted">Long lists stop at {SHOWN} rows here; the export has them all.</p>}
    </div>
  )
}
