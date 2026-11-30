import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { Link, useRoute } from './router'
import { Shell, ScreenHead } from './shell'
import { Account } from './screens/Account'
import { Alerts } from './screens/Alerts'
import { Changes } from './screens/Changes'
import { Overview } from './screens/Overview'
import { WatchDetail } from './screens/WatchDetail'
import { Watches } from './screens/Watches'
import { Empty, Panel } from './ui'
import './app.css'

function Screen() {
  const route = useRoute()
  switch (route.screen) {
    case 'overview':
      return <Overview />
    case 'watches':
      return <Watches />
    case 'watch':
      return <WatchDetail key={route.id} id={route.id} />
    case 'changes':
      return <Changes />
    case 'alerts':
      return <Alerts />
    case 'account':
      return <Account />
    default:
      return (
        <>
          <ScreenHead title="No such page" />
          <Panel>
            <Empty title="This page is not in the dashboard" action={<Link to="/dashboard" className="btn btn--card">Go to the overview</Link>} />
          </Panel>
        </>
      )
  }
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Shell>
      <Screen />
    </Shell>
  </StrictMode>,
)
