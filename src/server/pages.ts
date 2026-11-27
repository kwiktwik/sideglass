import type { IncomingMessage } from 'node:http'
import type { AuditSummary } from './audits'

/** Text for HTML. */
export const esc = (value: unknown) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

export function cookieToken(req: IncomingMessage): string | null {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [name, ...value] = part.trim().split('=')
    if (name === 'sg_lab') {
      try {
        return decodeURIComponent(value.join('='))
      } catch {
        return null
      }
    }
  }
  return null
}

const STYLE = `
:root{--bg:#f4f5f7;--card:#fff;--text:#16181d;--muted:#5d6470;--line:#dde0e6;--accent:#2f6fde;--ok:#1d8a4e;--warn:#b26b00}
@media (prefers-color-scheme:dark){:root{--bg:#0f1115;--card:#171a21;--text:#e8eaef;--muted:#9aa2b1;--line:#2a2f3a;--accent:#6aa0ff;--ok:#4cc483;--warn:#f0b35a}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:14px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:980px;margin:0 auto;padding:28px 16px}h1{font-size:22px;margin:0 0 4px}h2{font-size:15px;margin:28px 0 10px;color:var(--muted);font-weight:600}
.muted{color:var(--muted)}.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:12px}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px 16px}
.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.dot{width:8px;height:8px;border-radius:50%;background:var(--muted)}
.dot.on{background:var(--ok)}.dot.wait{background:var(--warn)}a{color:var(--accent)}
.btn{display:inline-block;padding:6px 12px;border-radius:7px;border:1px solid var(--line);background:var(--card);color:var(--text);text-decoration:none;font:inherit;cursor:pointer}
.btn.primary{background:var(--accent);border-color:var(--accent);color:#fff}code{font:12px ui-monospace,Menlo,monospace;background:var(--bg);padding:2px 5px;border-radius:4px;word-break:break-all}
table{width:100%;border-collapse:collapse}td,th{text-align:left;padding:6px 8px;border-bottom:1px solid var(--line);vertical-align:top}
input[type=password]{width:100%;padding:8px;border:1px solid var(--line);border-radius:7px;background:var(--card);color:var(--text);font:inherit}
video{max-width:100%;max-height:70vh;border-radius:8px;background:#000}
`

const shell = (title: string, body: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${STYLE}</style></head><body><main>${body}</main></body></html>`

export function loginPage(error?: string): string {
  return shell(
    'Sideglass Lab',
    `<h1>Sideglass Lab</h1><p class="muted">Paste the lab token. It is in <code>lab-token</code> in the lab's data folder, or in <code>SIDEGLASS_TOKEN</code>.</p>
<form method="post" action="/login" class="card" style="max-width:420px"><input type="password" name="token" autofocus autocomplete="current-password" placeholder="Lab token">
${error ? `<p style="color:#d04040">${esc(error)}</p>` : ''}<p><button class="btn primary">Sign in</button></p></form>`,
  )
}

export interface SlotRow {
  slot: number
  phone: string | null
  running: boolean
  starting: boolean
  step: string | null
  requests: number
  viewers: number
  recording: boolean
}

export function labPage(slots: SlotRow[], audits: AuditSummary[]): string {
  const cards = slots
    .map((s) => {
      const state = s.running ? 'Ready' : s.starting ? (s.step ?? 'Starting') : s.phone ? 'Stopped' : 'Not set up'
      return `<div class="card"><div class="row"><span class="dot ${s.running ? 'on' : s.starting ? 'wait' : ''}"></span><strong>Phone ${s.slot}</strong>
<span class="muted">${esc(s.phone ?? '')}</span>${s.recording ? '<span class="muted">· ● recording</span>' : ''}</div>
<p class="muted" style="margin:6px 0 10px">${esc(state)} · ${s.requests} requests · ${s.viewers} watching</p>
<div class="row"><a class="btn primary" href="/d/${s.slot}/">Open</a>${
        s.running || s.starting ? `<form method="post" action="/d/${s.slot}/stop" style="margin:0"><button class="btn">Stop</button></form>` : ''
      }</div>
<p class="muted" style="margin:10px 0 0;font-size:12px">MCP: <code>/d/${s.slot}/mcp</code></p></div>`
    })
    .join('')
  const auditRows = audits.length
    ? `<table><tr><th>Uploaded</th><th>Capture</th><th>Requests</th><th></th></tr>${audits
        .map(
          (a) =>
            `<tr><td>${esc(new Date(a.uploadedAt).toLocaleString())}</td><td>${esc(a.name)}</td><td>${a.requests ?? '—'}</td><td><a href="/audits/${a.id}/">View</a></td></tr>`,
        )
        .join('')}</table>`
    : '<p class="muted">None yet. In Sideglass Audit on a phone, set the lab URL and token, then Upload to lab.</p>'
  return shell(
    'Sideglass Lab',
    `<h1>Sideglass Lab</h1><p class="muted">Phones on this server. Open one to use it, see its API calls and record it. Agents connect to a phone over MCP.</p>
<div class="grid">${cards}</div><h2>Uploads from phones (Sideglass Audit)</h2><div class="card">${auditRows}</div>
<h2>Connect an agent</h2><div class="card"><p>Claude Code:</p><p><code>claude mcp add --transport http sideglass-1 https://&lt;this host&gt;/d/1/mcp --header "Authorization: Bearer &lt;lab token&gt;"</code></p>
<p class="muted">Behind Cloudflare Access, also pass a service token: <code>--header "CF-Access-Client-Id: …" --header "CF-Access-Client-Secret: …"</code></p></div>`,
  )
}

export function auditPage(audit: AuditSummary, files: string[], hosts: [string, number][]): string {
  const videos = files.filter((f) => /\.(webm|mp4)$/i.test(f))
  const link = (f: string) => `/audits/${audit.id}/${f.split('/').map(encodeURIComponent).join('/')}`
  return shell(
    `${audit.name} · Sideglass Lab`,
    `<p><a href="/">← Lab</a></p><h1>${esc(audit.name)}</h1><p class="muted">Uploaded ${esc(new Date(audit.uploadedAt).toLocaleString())} · ${
      audit.requests ?? 0
    } requests</p>
${videos.map((v) => `<div class="card" style="margin-bottom:12px"><video controls preload="metadata" src="${esc(link(v))}"></video></div>`).join('')}
<h2>Files</h2><div class="card"><table>${files
      .map((f) => `<tr><td>${esc(f)}</td><td><a href="${esc(link(f))}?download">Download</a></td></tr>`)
      .join('')}</table><p class="muted">Open the HAR in a phone's window (Open HAR) to browse the requests, or in Chrome DevTools.</p></div>
${hosts.length ? `<h2>Hosts</h2><div class="card"><table>${hosts.map(([h, n]) => `<tr><td>${esc(h)}</td><td>${n}</td></tr>`).join('')}</table></div>` : ''}`,
  )
}
