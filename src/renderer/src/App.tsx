import { useEffect, useMemo, useState } from 'react'
import type { Device, ExchangeSummary, LogLine, NotificationEntry, PhoneInput, Progress, Settings, TlsFailure } from '../../shared'
import { DeviceSwitch, PhoneChoice, SettingsDialog } from './PhoneChoice'
import { Phone } from './Phone'
import { Requests } from './Requests'
import { Logs } from './Logs'
import { Refused } from './Refused'
import { Setup } from './Setup'
import { Storage } from './Storage'
import { Versions } from './Versions'
import { Profile } from './Profile'
import { RemoteConfig, SdkEvents } from './SdkViews'
import { Code, type CodeRequest } from './Code'
import { Timeline } from './Timeline'
import { Notifications } from './Notifications'
import { ScreenMap } from './ScreenMap'
import { WatchersButton } from './Watch'
import { UpstreamBadge } from './NetworkExit'
import { UpdateToast } from './Update'
import { Icon } from './icons'
import { AnalyticsPrompt, needsAnswer, useAnalyticsState } from './Analytics'

type Tab = 'requests' | 'timeline' | 'notifications' | 'screens' | 'logs' | 'refused' | 'storage' | 'code' | 'versions' | 'profile' | 'events' | 'config'

export function App() {
  const [progress, setProgress] = useState<Record<string, Progress>>({})
  const [setupLog, setSetupLog] = useState<string[]>([])
  const [exchanges, setExchanges] = useState<Map<string, ExchangeSummary>>(new Map())
  const [refused, setRefused] = useState<TlsFailure[]>([])
  const [logs, setLogs] = useState<LogLine[]>([])
  const [inputs, setInputs] = useState<PhoneInput[]>([])
  const [notes, setNotes] = useState<NotificationEntry[]>([])
  const [tab, setTab] = useState<Tab>('requests')
  const [appPid, setAppPid] = useState<number | null>(null)
  const [focusApp, setFocusApp] = useState<string | null>(null)
  /** null until loaded; no `phone` yet means first run: ask. */
  const [settings, setSettings] = useState<Settings | null>(null)
  const [showSettings, setShowSettings] = useState(false)
  const [activeDevice, setActiveDevice] = useState<Device>('capture')
  const [unpinRequest, setUnpinRequest] = useState<{ pkg: string; n: number } | null>(null)
  const [protoTypes, setProtoTypes] = useState<string[]>([])
  const [archive, setArchive] = useState<ExchangeSummary[] | null>(null)
  const [codeRequest, setCodeRequest] = useState<CodeRequest | null>(null)
  const ready = progress.ready?.state === 'done'
  const [analytics, setAnalytics] = useAnalyticsState()

  /** Save the phone choice and start a fresh session with it. */
  const choose = async (next: Settings) => {
    const saved = await window.api.saveSettings(next)
    setShowSettings(false)
    setProgress({})
    setSetupLog([])
    setExchanges(new Map())
    setRefused([])
    setLogs([])
    setInputs([])
    setNotes([])
    setAppPid(null)
    setFocusApp(null)
    setActiveDevice('capture')
    setSettings(saved)
    void window.api.start()
  }

  useEffect(() => {
    const offs = [
      window.api.on('progress', (p) => setProgress((prev) => ({ ...prev, [p.step]: p }))),
      window.api.on('setup-log', (line) => setSetupLog((prev) => [...prev.slice(-200), line])),
      window.api.on('exchanges', (batch) =>
        setExchanges((prev) => {
          const next = new Map(prev)
          for (const e of batch) next.set(e.id, e)
          return next
        }),
      ),
      window.api.on('tls-failure', (f) =>
        setRefused((prev) => {
          const index = prev.findIndex((row) => row.id === f.id)
          if (index === -1) return [...prev.slice(-999), f]
          const next = prev.slice()
          next[index] = f
          return next
        }),
      ),
      window.api.on('logcat', (lines) => setLogs((prev) => [...prev, ...lines].slice(-5000))),
      window.api.on('notification', (n) =>
        setNotes((prev) => {
          const index = prev.findIndex((row) => row.id === n.id)
          if (index === -1) return [...prev, n].slice(-1000)
          const next = prev.slice()
          next[index] = n
          return next
        }),
      ),
      window.api.on('input', (input) =>
        setInputs((prev) => {
          const index = prev.findIndex((row) => row.id === input.id)
          if (index === -1) return [...prev, input].slice(-2000)
          const next = prev.slice()
          next[index] = input
          return next
        }),
      ),
    ]
    void window.api.settings().then((s) => {
      setSettings(s)
      if (s.phone) void window.api.start()
    })
    return () => offs.forEach((off) => off())
  }, [])

  const list = useMemo(() => [...exchanges.values()], [exchanges])

  // feature_first_used for tabs. The main process sends each once, and only if analytics is on.
  useEffect(() => {
    if (ready && tab !== 'screens') void window.api.analyticsFeature(`tab_${tab}`).catch(() => undefined)
  }, [ready, tab])

  const prompt = analytics && needsAnswer(analytics) && (
    <AnalyticsPrompt state={analytics} onAnswer={(answers) => void setAnalytics(answers)} />
  )

  if (!settings) return null
  if (!settings.phone) {
    return (
      <div className="setup">
        <h1>Sideglass</h1>
        <p className="muted">Which phone should Sideglass watch? You can change this later in Settings.</p>
        <PhoneChoice initial={settings} saveLabel="Continue" onSave={choose} />
        <UpdateToast />
        {prompt}
      </div>
    )
  }
  const dialog = showSettings && (
    <SettingsDialog initial={settings} onClose={() => setShowSettings(false)} onSave={choose} />
  )
  if (!ready) {
    return (
      <>
        <Setup
          mode={settings.phone}
          progress={progress}
          log={setupLog}
          onRetry={() => void window.api.start()}
          onChangePhone={() => setShowSettings(true)}
        />
        <UpdateToast />
        {dialog}
        {prompt}
      </>
    )
  }

  return (
    <div className="app">
      <section className="left">
        <header className="topbar">
          <div className="topbar-actions">
            <DeviceSwitch current={settings} onSave={(s) => void choose(s)} />
            <UpstreamBadge onOpen={() => setShowSettings(true)} />
            <div className="spacer" />
            <WatchersButton />
            <button
              onClick={async () => {
                await window.api.clear()
                setExchanges(new Map())
                setRefused([])
                setLogs([])
                setInputs([])
                setNotes([])
              }}
            >
              Clear
            </button>
            <button title="Every request as HAR, including ones the filter hides. To save a filtered set, use Save on Requests." onClick={() => void window.api.exportHar()}>Export HAR</button>
            <button
              onClick={() =>
                void window.api.openHar().then((rows) => {
                  if (!rows) return
                  setArchive(rows)
                  setTab('requests')
                })
              }
            >
              Open HAR
            </button>
            <button title="Settings" onClick={() => setShowSettings(true)}>
              <Icon name="settings" />
              Settings
            </button>
          </div>
          <nav className="tabs">
            <button className={tab === 'requests' ? 'on' : ''} onClick={() => setTab('requests')}>
              Requests <span className="count">{list.length}</span>
            </button>
            <button className={tab === 'timeline' ? 'on' : ''} onClick={() => setTab('timeline')}>
              Timeline <span className="count">{inputs.length}</span>
            </button>
            <button className={tab === 'notifications' ? 'on' : ''} onClick={() => setTab('notifications')}>
              Notifications <span className="count">{notes.length}</span>
            </button>
            <button className={tab === 'screens' ? 'on' : ''} onClick={() => setTab('screens')} title="The screens visited, and the taps between them">
              Screens
            </button>
            <button className={tab === 'events' ? 'on' : ''} onClick={() => setTab('events')} title="Analytics events the app's SDKs sent">
              Analytics
            </button>
            <button className={tab === 'config' ? 'on' : ''} onClick={() => setTab('config')} title="Remote config, feature flags and experiments the app was served">
              Config
            </button>
            <button className={tab === 'logs' ? 'on' : ''} onClick={() => setTab('logs')}>
              Logs
            </button>
            <button className={tab === 'refused' ? 'on' : ''} onClick={() => setTab('refused')}>
              Refused TLS <span className={refused.length ? 'count warn' : 'count'}>{refused.length}</span>
            </button>
            <button className={tab === 'storage' ? 'on' : ''} onClick={() => setTab('storage')}>
              Storage
            </button>
            <button className={tab === 'code' ? 'on' : ''} onClick={() => setTab('code')} title="Decompile an app and read its code">
              Code
            </button>
            <button className={tab === 'versions' ? 'on' : ''} onClick={() => setTab('versions')} title="Diff two versions of an app">
              Versions
            </button>
            <button className={tab === 'profile' ? 'on' : ''} onClick={() => setTab('profile')} title="Permissions, exported components, deep links, SDKs and signing certificate of an app">
              Profile
            </button>
          </nav>
        </header>
        {tab === 'requests' && (
          <Requests
            list={archive ?? list}
            focusApp={focusApp}
            archived={archive != null}
            protoTypes={protoTypes}
            onLive={() => setArchive(null)}
            onArchive={setArchive}
            onLoadProto={() => void window.api.loadProto().then(setProtoTypes)}
            onFindInCode={(pkg, query) => {
              setCodeRequest({ pkg, query, n: Date.now() })
              setTab('code')
            }}
          />
        )}
        {tab === 'timeline' && <Timeline inputs={inputs} requests={list} notifications={notes} focusApp={focusApp} />}
        {tab === 'notifications' && <Notifications list={notes} requests={list} />}
        {tab === 'screens' && <ScreenMap requestCount={list.length} />}
        {tab === 'events' && <SdkEvents requestCount={list.length} />}
        {tab === 'config' && <RemoteConfig requestCount={list.length} />}
        {tab === 'logs' && <Logs lines={logs} pid={appPid} />}
        {tab === 'refused' && <Refused list={refused} onUnpin={(pkg) => setUnpinRequest({ pkg, n: Date.now() })} />}
        {tab === 'storage' && <Storage pkg={focusApp} />}
        {tab === 'versions' && <Versions focusApp={focusApp} />}
        {tab === 'profile' && <Profile focusApp={focusApp} />}
        {/* Kept mounted so the open file, tree and search survive a trip to another tab. */}
        <div className={tab === 'code' ? 'code-host' : 'code-host hidden'}>
          <Code focusApp={focusApp} request={codeRequest} onTimeline={() => setTab('timeline')} />
        </div>
      </section>
      <Phone
        mode={settings.phone}
        activeDevice={activeDevice}
        unpinRequest={unpinRequest}
        onActiveDevice={setActiveDevice}
        onLaunched={(pid, pkg) => {
          setAppPid(pid)
          // USB capture is not tagged, so filtering to the package would hide every row.
          if (pkg && settings.phone === 'virtual') setFocusApp(pkg)
        }}
      />
      <UpdateToast />
      {dialog}
      {prompt}
    </div>
  )
}
