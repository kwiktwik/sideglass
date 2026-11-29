import { useEffect, useState } from 'react'
import type { UpsellId } from '../../shared'
import { useAccountState } from './Account'
import { upsellVisible } from './plan'

/** One sentence each, naming what the paid plan adds. The local feature next to it always works. */
export const UPSELL_TEXT: Record<UpsellId, { title: string; benefit: string }> = {
  watch: {
    title: 'Hosted watches',
    benefit: 'A paid Sideglass Cloud plan runs your watches on our servers, so there is no Worker of your own to deploy and keep running.',
  },
  'cloud-phone': {
    title: 'Cloud phone',
    benefit: 'A paid Sideglass Cloud plan gives you an Android phone in the cloud, so you can capture apps without an emulator or a USB phone here.',
  },
  'share-link': {
    title: 'Share link',
    benefit: 'A paid Sideglass Cloud plan turns these requests into a private link your teammates open in the browser, with no file to send.',
  },
}

/** Whether this prompt shows, and a way to turn it off for good. Hidden while loading. */
export function useUpsell(id: UpsellId): { visible: boolean; dismiss: () => void } {
  const [account] = useAccountState()
  const [dismissed, setDismissed] = useState<UpsellId[] | null>(null)
  useEffect(() => {
    let stale = false
    void window.api.upsellsDismissed().then(
      (list) => !stale && setDismissed(list),
      () => undefined,
    )
    return () => {
      stale = true
    }
  }, [])
  return {
    visible: upsellVisible(account, dismissed, id),
    dismiss: () => {
      // Hidden at once; saved for good in settings.json.
      setDismissed((list) => [...(list ?? []), id])
      void window.api.dismissUpsell(id).catch(() => undefined)
    },
  }
}

/** The prompt itself: what the paid plan adds, See plans, and Don't show again. Never blocks anything. */
export function UpsellNote({ id, onDismiss }: { id: UpsellId; onDismiss: () => void }) {
  const text = UPSELL_TEXT[id]
  return (
    <div className="upsell" role="note">
      <span>
        <b>{text.title}</b> · {text.benefit}
      </span>
      <span className="upsell-actions">
        <button type="button" className="link" onClick={() => void window.api.openPlans().catch(() => undefined)}>
          See plans
        </button>
        <button type="button" className="link muted" onClick={onDismiss}>
          Don't show again
        </button>
      </span>
    </div>
  )
}

/** A prompt that hides itself once dismissed. */
export function Upsell({ id }: { id: UpsellId }) {
  const { visible, dismiss } = useUpsell(id)
  return visible ? <UpsellNote id={id} onDismiss={dismiss} /> : null
}
