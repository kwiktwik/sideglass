import { createContext, useContext, useEffect, useState, type ReactNode } from 'react'
import { LEGAL } from '../../src/legal'
import { api, type Me } from './api'
import { day } from './format'
import { Link, useRoute, useSearch } from './router'
import { NAV, section } from './routes'
import { useAction, useResource, type Resource } from './ui'

/** The signed-in person and workspace, loaded once for the shell and every screen. */
const MeContext = createContext<{ me: Resource<Me>; reload: () => void }>({ me: { state: 'loading' }, reload: () => {} })
export const useMe = () => useContext(MeContext)

/** The design's top bar: the wordmark, six destinations and who is signed in. Under 60rem it folds into a menu. */
export function Shell({ children }: { children: ReactNode }) {
  const [me, reload] = useResource(api.me, [])
  const route = useRoute()
  const search = useSearch()
  const current = section(route, search)
  const [menuOpen, setMenuOpen] = useState(false)
  // A new screen closes the phone menu.
  const where = `${current}:${route.screen === 'watch' || route.screen === 'app' || route.screen === 'run' ? route.id : ''}`
  useEffect(() => setMenuOpen(false), [where])
  const label = route.screen === 'watch' ? 'Watch' : route.screen === 'app' ? 'App' : route.screen === 'run' ? 'Agent run' : NAV.find((item) => item.section === current)?.label
  useEffect(() => {
    document.title = label ? `${label} · Sideglass Cloud` : 'Sideglass Cloud'
  }, [label])

  return (
    <MeContext.Provider value={{ me, reload }}>
      <a className="skip" href="#main">
        Skip to content
      </a>
      <header className="top">
        <div className="top-in">
          <Link to="/dashboard" className="mark">
            Sideglass Cloud
          </Link>
          <button type="button" className="btn btn-card menu-toggle" aria-expanded={menuOpen} aria-controls="primary-nav" onClick={() => setMenuOpen((open) => !open)}>
            Menu
          </button>
          <div id="primary-nav" className={`top-nav${menuOpen ? ' top-nav--open' : ''}`}>
            <nav aria-label="Main">
              <ul className="nav">
                {NAV.map((item) => (
                  <li key={item.section}>
                    <Link to={item.to} aria-current={item.section === current ? 'page' : undefined}>
                      {item.label}
                    </Link>
                  </li>
                ))}
              </ul>
            </nav>
            {me.state === 'ready' ? <span className="who">{me.data.email}</span> : null}
          </div>
        </div>
      </header>
      {me.state === 'ready' ? <AccountBanners me={me.data} reload={reload} /> : null}
      <main id="main" className="wrap" tabIndex={-1}>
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
        <button type="button" className="btn btn-ink" aria-busy={accept.busy} disabled={accept.busy} onClick={() => accept.run(() => api.acceptLegal({ ...LEGAL })).then((done) => done && reload())}>
          Accept
        </button>
        {accept.error ? <p className="err">{accept.error}</p> : null}
      </div>,
    )
  }
  if (me.deletionDueAt) {
    banners.push(
      <div className="banner" key="deletion" role="region" aria-label="Account deletion">
        <p>This account will be deleted by {day(me.deletionDueAt)}. Watches and alerts are paused until then.</p>
        <Link to="/dashboard/account" className="btn btn-card">
          Keep my account
        </Link>
      </div>,
    )
  }
  if (me.entitlements.suspended) {
    banners.push(
      <div className="banner" key="suspended" role="region" aria-label="Suspension">
        <p className="err">This workspace is suspended. Watches are paused and paid actions are refused. Email hello.kwiktwik@gmail.com to ask why.</p>
      </div>,
    )
  }
  if (me.entitlements.status === 'grace' && me.entitlements.graceUntil) {
    banners.push(
      <div className="banner" key="grace" role="region" aria-label="Payment">
        <p className="err">
          The last payment failed. Update the card by {day(me.entitlements.graceUntil)} to keep the {me.entitlements.planName} plan.
        </p>
        <Link to="/dashboard/account" className="btn btn-card">
          Billing
        </Link>
      </div>,
    )
  }
  return banners.length ? <div className="banners">{banners}</div> : null
}

const POLICY_NAMES: Record<string, string> = { terms: 'terms', privacy: 'privacy policy', aup: 'acceptable use policy' }

/** A screen's heading: the title, the lead under it, and its actions on the right. */
export function ScreenHead({ title, lede, actions, crumb }: { title: ReactNode; lede?: ReactNode; actions?: ReactNode; crumb?: ReactNode }) {
  return (
    <>
      {crumb ? (
        <nav className="crumb" aria-label="Breadcrumb">
          {crumb}
        </nav>
      ) : null}
      <div className="head">
        <div>
          <h1>{title}</h1>
          {lede ? <div className="lead">{lede}</div> : null}
        </div>
        {actions ? <div className="actions">{actions}</div> : null}
      </div>
    </>
  )
}
