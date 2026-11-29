// Fills in the download buttons from /api/release. Without JavaScript, or if that call fails,
// the page keeps its plain link to the GitHub releases page.
import { detectOS, formatSize } from './os.mjs'

const LABELS = {
  'mac-arm64': ['Download for Mac', 'Apple Silicon'],
  'mac-x64': ['Download for Mac', 'Intel'],
  windows: ['Download for Windows', '64-bit'],
  'linux-appimage': ['Download for Linux', 'AppImage'],
  'linux-deb': ['Download for Linux', '.deb'],
}
const SHORT = {
  'mac-arm64': 'Mac (Apple Silicon)',
  'mac-x64': 'Mac (Intel)',
  windows: 'Windows',
  'linux-appimage': 'Linux AppImage',
  'linux-deb': 'Linux .deb',
}

async function navigatorInfo() {
  const info = { userAgent: navigator.userAgent, platform: navigator.platform }
  const data = navigator.userAgentData
  if (data) {
    info.uaPlatform = data.platform
    try {
      info.architecture = (await data.getHighEntropyValues(['architecture'])).architecture
    } catch {}
  }
  return info
}

function link(target, download, primary) {
  const a = document.createElement('a')
  a.href = download.url
  a.className = primary ? 'btn primary' : ''
  if (primary) {
    const [label, detail] = LABELS[target]
    a.append(label, ' ')
    const small = document.createElement('small')
    small.textContent = [detail, formatSize(download.size)].filter(Boolean).join(' · ')
    a.append(small)
  } else {
    a.textContent = SHORT[target]
  }
  return a
}

async function render(root) {
  const [nav, response] = await Promise.all([navigatorInfo(), fetch('/api/release', { headers: { accept: 'application/json' } })])
  if (!response.ok) return
  const { release } = await response.json()
  const { os, target, archKnown } = detectOS(nav)
  root.replaceChildren()

  if (!release) {
    const p = document.createElement('p')
    p.innerHTML =
      'No desktop installer is published yet. <a href="/docs/#from-source">Run it from source</a> (three commands), or watch the <a href="https://github.com/kwiktwik/sideglass/releases">releases page</a>.'
    root.append(p)
    return
  }

  const downloads = release.downloads
  const primary = target && downloads[target] ? target : null
  if (primary) root.append(link(primary, downloads[primary], true))
  else {
    const note = document.createElement('p')
    note.className = 'muted'
    note.textContent = os === 'other' ? 'Sideglass runs on a Mac, Windows or Linux computer. Pick an installer:' : 'Pick an installer:'
    root.append(note)
  }

  const others = document.createElement('div')
  others.className = 'others'
  if (os === 'mac' && !archKnown && primary === 'mac-arm64' && downloads['mac-x64']) {
    others.append('Older Intel Mac? ', link('mac-x64', downloads['mac-x64'], false), document.createElement('br'))
  }
  others.append(`Version ${release.version} · `)
  for (const t of Object.keys(SHORT)) {
    if (t !== primary && downloads[t]) others.append(link(t, downloads[t], false))
  }
  const all = document.createElement('a')
  all.href = release.url
  all.textContent = 'release notes'
  others.append(all)
  root.append(others)
}

const root = document.querySelector('[data-download]')
if (root) render(root).catch(() => {})
