import type {
  AlertChannel,
  AlertRule,
  AlertSend,
  Analysis,
  ApiToken,
  BillingNotice,
  BlockHost,
  BlockRequest,
  CapacityChoice,
  ChangeEvent,
  DeviceGrant,
  DigestMark,
  HeldAlert,
  HostBackoff,
  HostHit,
  MagicLink,
  OAuthState,
  SdkRule,
  Session,
  ShareLink,
  Snapshot,
  TrackedApp,
  User,
  Watch,
  WatchRun,
  Workspace,
} from './model'
import type { PlanRecord } from './plans'

export interface StoreData {
  users: User[]
  workspaces: Workspace[]
  sessions: Session[]
  magic: MagicLink[]
  devices: DeviceGrant[]
  oauth: OAuthState[]
  tokens: ApiToken[]
  notices: BillingNotice[]
  apps: TrackedApp[]
  snapshots: Snapshot[]
  changes: ChangeEvent[]
  watches: Watch[]
  runs: WatchRun[]
  channels: AlertChannel[]
  rules: AlertRule[]
  alertSends: AlertSend[]
  held: HeldAlert[]
  analyses: Analysis[]
  fingerprints: SdkRule[] | null
  /** Plan records. Null means the shipped defaults. */
  plans: PlanRecord[] | null
  blocks: BlockHost[]
  blockRequests: BlockRequest[]
  choices: CapacityChoice[]
  digests: DigestMark[]
  hostHits: HostHit[]
  hostBackoffs: HostBackoff[]
  shares: ShareLink[]
}

const KEYS = [
  'users',
  'workspaces',
  'sessions',
  'magic',
  'devices',
  'oauth',
  'tokens',
  'notices',
  'apps',
  'snapshots',
  'changes',
  'watches',
  'runs',
  'channels',
  'rules',
  'alertSends',
  'held',
  'analyses',
  'blocks',
  'blockRequests',
  'choices',
  'digests',
  'hostHits',
  'hostBackoffs',
  'shares',
] as const

/** In-memory store. `toJSON` round-trips through SQLite in the cloud server. */
export class MemoryStore {
  users: User[] = []
  workspaces: Workspace[] = []
  sessions: Session[] = []
  magic: MagicLink[] = []
  devices: DeviceGrant[] = []
  oauth: OAuthState[] = []
  tokens: ApiToken[] = []
  notices: BillingNotice[] = []
  apps: TrackedApp[] = []
  snapshots: Snapshot[] = []
  changes: ChangeEvent[] = []
  watches: Watch[] = []
  runs: WatchRun[] = []
  channels: AlertChannel[] = []
  rules: AlertRule[] = []
  alertSends: AlertSend[] = []
  held: HeldAlert[] = []
  analyses: Analysis[] = []
  fingerprints: SdkRule[] | null = null
  plans: PlanRecord[] | null = null
  blocks: BlockHost[] = []
  blockRequests: BlockRequest[] = []
  choices: CapacityChoice[] = []
  digests: DigestMark[] = []
  hostHits: HostHit[] = []
  hostBackoffs: HostBackoff[] = []
  shares: ShareLink[] = []

  toJSON(): StoreData {
    const data = {} as StoreData
    for (const key of KEYS) data[key] = this[key] as never
    data.fingerprints = this.fingerprints
    data.plans = this.plans
    return JSON.parse(JSON.stringify(data)) as StoreData
  }

  static fromJSON(raw: Partial<StoreData> | null | undefined): MemoryStore {
    const store = new MemoryStore()
    if (!raw) return store
    for (const key of KEYS) {
      const value = raw[key]
      if (Array.isArray(value)) (store[key] as unknown[]) = value
    }
    store.fingerprints = Array.isArray(raw.fingerprints) ? raw.fingerprints : null
    store.plans = Array.isArray(raw.plans) ? raw.plans : null
    return store
  }
}
