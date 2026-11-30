import { createContext, useContext, useEffect, useState, type ReactNode } from 'react'
import { LEGAL } from '../../src/legal'
import { api, type Me } from './api'
import { day } from './format'
import { Link, useRoute } from './router'
import { NAV, section } from './routes'
import { useAction, useResource, type Resource } from './ui'

/** The signed-in person and workspace, loaded once for the shell and every screen. */
const MeContext = createContext<{ me: Resource<Me>; reload: () => void }>({ me: { state: 'loading' }, reload: () => {} })
export const useMe = () => useContext(MeContext)

export function Shell({ children }: { children: ReactNode }) {
  const [me, reload] = useResource(api.me, [])
  const route = useRoute()
  const current = section(route)
  const [menuOpen, setMenuOpen] = useState(false)
  // A new screen closes the phone menu.
  const where = route.screen === 'watch' ? `watch:${route.id}` : route.screen
  useEffect(() => setMenuOpen(false), [where])
  const label = NAV.find((item) => item.screen === current)?.label
  useEffect(() => {
    document.title = label ? `${label} · Sideglass Cloud` : 'Sideglass Cloud'
  }, [label])

  return (
    <MeContext.Provider value={{ me, reload }}>
      <a className="skip" href="#main">
        Skip to content
      </a>
      <header className="topbar">
        <div className="topbar-inner">
          <Link to="/dashboard" className="wordmark">
            Sideglass Cloud
          </Link>
          <button type="button" className="btn btn--card menu-toggle" aria-expanded={menuOpen} aria-controls="primary-nav" onClick={() => setMenuOpen((open) => !open)}>
            Menu
          </button>
          <nav id="primary-nav" className={`nav${menuOpen ? ' nav--open' : ''}`} aria-label="Dashboard">
            <ul>
              {NAV.map((item) => (
                <li key={item.screen}>
                  <Link to={item.to} className="nav-link" aria-current={item.screen === current ? 'page' : undefined}>
                    {item.label}
                  </Link>
                </li>
              ))}
            </ul>
            <div className="nav-who">
              {me.state === 'ready' ? <span className="muted nav-email">{me.data.email}</span> : null}
              <form method="post" action="/logout">
                <button type="submit" className="btn btn--quiet">
                  Sign out
                </button>
              </form>
            </div>
          </nav>
        </div>
      </header>
      {me.state === 'ready' ? <AccountBanners me={me.data} reload={reload} /> : null}
      <main id="main" className="main" tabIndex={-1}>
        {children}
      </main>
    </MeContext.Provider>
  )
}

/** What the account needs before anything else: new policies, a pending deletion, a suspension, a failed payment. */
function AccountBanners({ me, reload }: { me: Me; reload: () => void }) {
  const accept = useAction()
  const banners: ReactNode[] = []
  if (me.legalOutdated.length) {
    banners.push(
      <div className="banner" key="legal" role="region" aria-label="Policy update">
        <p>
          We updated the {me.legalOutdated.map((id) => POLICY_NAMES[id] ?? id).join(', ')}. Your account keeps working; accept the new version to keep it current.{' '}
          <a href="/legal/terms">Terms</a>, <a href="/legal/privacy">privacy</a>, <a href="/legal/acceptable-use">acceptable use</a>.
        </p>
        <button type="button" className="btn btn--ink" aria-busy={accept.busy} disabled={accept.busy} onClick={() => accept.run(() => api.acceptLegal({ ...LEGAL })).then((done) => done && reload())}>
          Accept
        </button>
        {accept.error ? <p className="error">{accept.error}</p> : null}
      </div>,
    )
  }
  if (me.deletionDueAt) {
    banners.push(
      <div className="banner" key="deletion" role="region" aria-label="Account deletion">
        <p>
          This account will be deleted by {day(me.deletionDueAt)}. Watches and alerts are paused until then. <Link to="/dashboard/account">Keep my account</Link>
        </p>
      </div>,
    )
  }
  if (me.entitlements.suspended) {
    banners.push(
      <div className="banner" key="suspended" role="region" aria-label="Suspension">
        <p>This workspace is suspended. Watches are paused and paid actions are refused. Email hello.kwiktwik@gmail.com to ask why.</p>
      </div>,
    )
  }
  if (me.entitlements.status === 'grace' && me.entitlements.graceUntil) {
    banners.push(
      <div className="banner" key="grace" role="region" aria-label="Payment">
        <p>
          The last payment failed. Update the card by {day(me.entitlements.graceUntil)} to keep the {me.entitlements.planName} plan. <Link to="/dashboard/account">Billing</Link>
        </p>
      </div>,
    )
  }
  return banners.length ? <div className="banners">{banners}</div> : null
}

const POLICY_NAMES: Record<string, string> = { terms: 'terms', privacy: 'privacy policy', aup: 'acceptable use policy' }

/** A screen's heading row: the title, a line under it, and its actions on the right. */
export function ScreenHead({ title, lede, actions, back }: { title: ReactNode; lede?: ReactNode; actions?: ReactNode; back?: { to: string; label: string } }) {
  return (
    <div className="screen-head">
      <div className="screen-title">
        {back ? (
          <Link to={back.to} className="back">
            {back.label}
          </Link>
        ) : null}
        <h1>{title}</h1>
        {lede ? <p className="muted lede">{lede}</p> : null}
      </div>
      {actions ? <div className="screen-actions">{actions}</div> : null}
    </div>
  )
}
