import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { Link, useRoute } from './router'
import { Shell, ScreenHead } from './shell'
import { Account } from './screens/Account'
import { Alerts } from './screens/Alerts'
import { AppDetail } from './screens/AppDetail'
import { Apps } from './screens/Apps'
import { Changes } from './screens/Changes'
import { Overview } from './screens/Overview'
import { RunDetail, Runs } from './screens/Runs'
import { WatchDetail } from './screens/WatchDetail'
import { Watches } from './screens/Watches'
import { Empty } from './ui'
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
    case 'apps':
      return <Apps />
    case 'app':
      return <AppDetail key={route.id} id={route.id} />
    case 'alerts':
      return <Alerts />
    case 'runs':
      return <Runs />
    case 'run':
      return <RunDetail key={route.id} id={route.id} />
    case 'account':
      return <Account />
    default:
      return (
        <>
          <ScreenHead title="No such page" />
          <Empty title="This page is not in the dashboard" action={<Link to="/dashboard" className="btn btn-card">Go to the overview</Link>} />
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
