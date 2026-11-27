import { createRoot } from 'react-dom/client'
import { App } from './App'
import { installWebApi } from './web-api'
import './styles.css'

// In Electron the preload has set window.api. In a browser this page is served by a lab server.
if (!('api' in window)) installWebApi()

createRoot(document.getElementById('root')!).render(<App />)
