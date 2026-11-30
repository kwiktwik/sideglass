/**
 * Every analytics event Sideglass can send, and every property on it. This file is the whole list.
 *
 * Rule (PRD X-11): no free text. A property is an enum, a boolean, a bounded number, or one of the
 * few constrained strings in ALLOWED_STRINGS (a random install id, the app version, a timestamp).
 * Nothing a capture can produce (URL, host, header, body, package name, file path, error message)
 * fits any of those, and every object is strict, so an extra key fails validation and the event is
 * dropped. analytics.test.ts walks these schemas to keep it that way.
 */
import { z } from 'zod'

export const EVENT_NAMES = ['app_opened', 'setup_step_reached', 'setup_step_failed', 'first_request_captured', 'feature_first_used', 'error'] as const
export type EventName = (typeof EVENT_NAMES)[number]

/** Setup steps. `root` is the Magisk step; `device` and `route` are the USB phone's own steps. */
export const SETUP_STEPS = ['sdk', 'ca', 'proxy', 'avd', 'boot', 'root', 'device', 'route', 'trust', 'ready'] as const
export type SetupStep = (typeof SETUP_STEPS)[number]

export const PHONE_MODES = ['virtual', 'usb'] as const

/** Kinds of failure, worked out from the error on this computer. The message itself never leaves. */
export const ERROR_CLASSES = [
  'java_missing',
  'sdk_missing',
  'download_failed',
  'virtualization_unsupported',
  'no_device',
  'device_unauthorized',
  'boot_timeout',
  'root_failed',
  'certificate_failed',
  'permission_denied',
  'disk_full',
  'network',
  'timeout',
  'process_exited',
  'unknown',
] as const
export type ErrorClass = (typeof ERROR_CLASSES)[number]

/** Where a non-setup error happened. */
export const ERROR_AREAS = ['setup', 'launch', 'install', 'decompile', 'clone', 'recording', 'network_exit', 'other'] as const
export type ErrorArea = (typeof ERROR_AREAS)[number]

/**
 * Tabs in the window, then features started from a button or an MCP tool, then MCP itself
 * (`mcp`: an agent called any tool; `agent_control`: an agent drove the screen). Sent once each per install.
 */
export const FEATURES = [
  'tab_requests',
  'tab_timeline',
  'tab_notifications',
  'tab_logs',
  'tab_refused',
  'tab_storage',
  'tab_code',
  'tab_versions',
  'tab_profile',
  'tab_events',
  'tab_config',
  'replay',
  'rules',
  'har_export',
  'har_open',
  'save_calls',
  'history',
  'proto',
  'decompile',
  'code_search',
  'code_export',
  'version_diff',
  'app_profile',
  'report',
  'sdk_events',
  'remote_config',
  'watcher',
  'recording',
  'clone',
  'apk_install',
  'fdroid_install',
  'play_install',
  'usb_install',
  'unpin',
  'hooks',
  'network_exit',
  'sms',
  'mcp',
  'agent_control',
] as const
export type Feature = (typeof FEATURES)[number]

export const PLATFORMS = ['darwin', 'win32', 'linux', 'other'] as const
export const ARCHS = ['x64', 'arm64', 'other'] as const

const phoneMode = z.enum(PHONE_MODES)
const errorClass = z.enum(ERROR_CLASSES)

/** What callers pass to track(): the event name and its own properties, nothing else. */
export const TrackInput = z.discriminatedUnion('event', [
  z.strictObject({ event: z.literal('app_opened'), properties: z.strictObject({}).optional() }),
  z.strictObject({
    event: z.literal('setup_step_reached'),
    properties: z.strictObject({ step: z.enum(SETUP_STEPS), phone_mode: phoneMode }),
  }),
  z.strictObject({
    event: z.literal('setup_step_failed'),
    properties: z.strictObject({ step: z.enum(SETUP_STEPS), phone_mode: phoneMode, error_class: errorClass }),
  }),
  z.strictObject({
    event: z.literal('first_request_captured'),
    properties: z.strictObject({
      phone_mode: phoneMode,
      /** True the first time this install ever captured a request; false on later sessions. */
      first_ever: z.boolean(),
      /** Whole seconds from Ready to the first request, capped at a day. */
      seconds_after_ready: z.number().int().min(0).max(86_400),
    }),
  }),
  z.strictObject({ event: z.literal('feature_first_used'), properties: z.strictObject({ feature: z.enum(FEATURES) }) }),
  z.strictObject({ event: z.literal('error'), properties: z.strictObject({ area: z.enum(ERROR_AREAS), error_class: errorClass }) }),
])
export type TrackInput = z.infer<typeof TrackInput>

/** The random id made on this computer for this install. Reset when analytics is turned off. */
export const InstallId = z.uuid()
/** The Sideglass version, as in package.json. Digits, dots and a short pre-release tag only. */
export const AppVersion = z
  .string()
  .max(32)
  .regex(/^\d+\.\d+\.\d+(-[0-9A-Za-z.]{1,16})?$/)
export const Timestamp = z.iso.datetime()

/** The only string schemas allowed anywhere in a payload. The test checks every string against this list. */
export const ALLOWED_STRINGS: readonly z.ZodType[] = [InstallId, AppVersion, Timestamp]

/** Sent with every event. `$` keys are PostHog switches: no person profile, no IP-to-location lookup. */
export const CommonProperties = z.strictObject({
  app_version: AppVersion,
  os: z.enum(PLATFORMS),
  arch: z.enum(ARCHS),
  $process_person_profile: z.literal(false),
  $geoip_disable: z.literal(true),
})
export type CommonProperties = z.infer<typeof CommonProperties>

/** One event as it goes over the wire (one item of PostHog's /batch/ body). */
export const WireEvent = z.strictObject({
  event: z.enum(EVENT_NAMES),
  distinct_id: InstallId,
  timestamp: Timestamp,
  properties: z.strictObject({
    ...CommonProperties.shape,
    step: z.enum(SETUP_STEPS).optional(),
    phone_mode: phoneMode.optional(),
    error_class: errorClass.optional(),
    first_ever: z.boolean().optional(),
    seconds_after_ready: z.number().int().min(0).max(86_400).optional(),
    feature: z.enum(FEATURES).optional(),
    area: z.enum(ERROR_AREAS).optional(),
  }),
})
export type WireEvent = z.infer<typeof WireEvent>

/** Session step ids → analytics steps. */
export function setupStepOf(step: string): SetupStep | null {
  if (step === 'magisk') return 'root'
  return (SETUP_STEPS as readonly string[]).includes(step) ? (step as SetupStep) : null
}

/** Sort an error into a class. Only the class is sent; the message stays on this computer. */
export function classifyError(error: unknown): ErrorClass {
  // A SetupError (setup-errors.ts) already knows its class; the window shows the same cause.
  if (error instanceof Error && error.name === 'SetupError') {
    const kind = (error as Error & { kind?: unknown }).kind
    if ((ERROR_CLASSES as readonly unknown[]).includes(kind)) return kind as ErrorClass
  }
  const text = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  if (!text) return 'unknown'
  const rules: [RegExp, ErrorClass][] = [
    [/java not found|JAVA_HOME/i, 'java_missing'],
    [/SDK not found|sdkmanager\)? not found|avdmanager\)? not found|cmdline-tools/i, 'sdk_missing'],
    [/KVM|virtuali[sz]ation|hypervisor|cannot run the virtual phone|ARM Linux|HAXM|WHPX|\bHVF\b|hardware acceleration|VT-x|AMD-V/i, 'virtualization_unsupported'],
    [/unauthori[sz]ed|allow USB debugging|accept the prompt/i, 'device_unauthorized'],
    [/no (phone|device)|device not found|not connected|no devices/i, 'no_device'],
    [/did not finish booting|boot.*time/i, 'boot_timeout'],
    [/magisk|ramdisk|\bsu\b|\broot(ed|ing)?\b/i, 'root_failed'],
    [/certificate|CA install|\bCA\b/i, 'certificate_failed'],
    [/download|SHA-256|HTTP \d{3}/i, 'download_failed'],
    [/EACCES|EPERM|permission denied/i, 'permission_denied'],
    [/ENOSPC|no space|not enough (disk )?space|disk full/i, 'disk_full'],
    [/ENOTFOUND|ECONNREFUSED|ECONNRESET|EAI_AGAIN|network|offline/i, 'network'],
    [/timed? ?out|ETIMEDOUT/i, 'timeout'],
    [/exited \d+|exit code/i, 'process_exited'],
  ]
  for (const [pattern, kind] of rules) if (pattern.test(text)) return kind
  return 'unknown'
}
