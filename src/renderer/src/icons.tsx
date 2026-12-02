/** The window's few icons, drawn as 16px strokes in the current text colour. Always beside a label or with an aria-label on the button. */
type Name = 'back' | 'home' | 'recents' | 'refresh' | 'settings' | 'record' | 'stop' | 'bell'

const PATHS: Record<Name, string> = {
  back: 'M10 3.5 5.5 8l4.5 4.5',
  home: 'M8 3.25a4.75 4.75 0 1 0 0 9.5 4.75 4.75 0 0 0 0-9.5Z',
  recents: 'M4 4h8v8H4z',
  refresh: 'M12.75 8a4.75 4.75 0 1 1-1.4-3.36M12.75 3v2.25H10.5',
  settings:
    'M8 10a2 2 0 1 0 0-4 2 2 0 0 0 0 4Zm5.2-1.1.95.75-1 1.75-1.15-.4a4.8 4.8 0 0 1-1.25.73l-.2 1.2h-2l-.2-1.2a4.8 4.8 0 0 1-1.25-.73l-1.15.4-1-1.75.95-.75a4.9 4.9 0 0 1 0-1.8l-.95-.75 1-1.75 1.15.4c.37-.31.8-.56 1.25-.73l.2-1.2h2l.2 1.2c.46.17.88.42 1.25.73l1.15-.4 1 1.75-.95.75a4.9 4.9 0 0 1 0 1.8Z',
  record: 'M8 4.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7Z',
  stop: 'M5 5h6v6H5z',
  bell: 'M4.5 11V7.5a3.5 3.5 0 0 1 7 0V11l1 1.25h-9L4.5 11ZM6.75 13.5h2.5',
}
const FILLED: Partial<Record<Name, true>> = { record: true, stop: true }

export function Icon({ name }: { name: Name }) {
  return (
    <svg className="icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path
        d={PATHS[name]}
        fill={FILLED[name] ? 'currentColor' : 'none'}
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}
