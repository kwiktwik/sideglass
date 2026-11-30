import { createRoot } from 'react-dom/client'
import { App } from './App'
import { applyMode } from './Appearance'
import { installCrashReports } from './crash'
import { installWebApi } from './web-api'
// Bundled, not fetched: the window works offline.
import '@fontsource-variable/geist'
import '@fontsource-variable/geist-mono'
import './styles.css'

// In Electron the preload has set window.api. In a browser this page is served by a lab server.
if (!('api' in window)) installWebApi()
installCrashReports()
applyMode()

createRoot(document.getElementById('root')!).render(<App />)
