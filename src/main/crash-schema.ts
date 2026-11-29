/**
 * Every crash report Sideglass can send (PRD P1-07). This file is the whole list.
 *
 * Same rule as analytics-schema.ts (X-11): no free text. A crash is PostHog's `$exception` event,
 * but its message is the error's class (analytics' ERROR_CLASSES) or the native crash reason, never
 * the text. A stack frame is an app-relative file (`app:///out/main/index.js`), a Node built-in
 * (`node:internal/...`), or `<external>`, with bounded line and column numbers. No function names,
 * no source lines, no variables. Every object is strict. analytics.test.ts walks this schema too.
 */
import { z } from 'zod'
import { AppVersion, ARCHS, ERROR_CLASSES, InstallId, PLATFORMS, Timestamp } from './analytics-schema'

/** Which process crashed. `gpu`, `utility` and `other` are Electron's own helper processes. */
export const CRASH_PROCESSES = ['main', 'renderer', 'gpu', 'utility', 'other'] as const
export type CrashProcess = (typeof CRASH_PROCESSES)[number]

/** Why a process died, as Electron reports it (render-process-gone, child-process-gone), or `minidump`. */
export const NATIVE_REASONS = ['crashed', 'oom', 'launch-failed', 'integrity-failure', 'minidump'] as const
export type NativeReason = (typeof NATIVE_REASONS)[number]

/** How the crash was caught. */
export const MECHANISMS = ['uncaught_exception', 'unhandled_rejection', 'window_error', 'window_rejection', 'process_gone', 'minidump'] as const
export type Mechanism = (typeof MECHANISMS)[number]

/**
 * An error's constructor name: `Error`, or one word ending in Error or Exception (TypeError,
 * AbortError). Anything else is sent as `Error`.
 */
export const ErrorType = z
  .string()
  .max(48)
  .regex(/^(Error|[A-Z][A-Za-z0-9]{0,40}(Error|Exception)|NativeCrash)$/)

/** A frame's file, after scrubbing. Never an absolute path, a URL with a host, or a package name. */
export const FrameFile = z.union([
  z
    .string()
    .max(200)
    .regex(/^app:\/\/\/(out|node_modules)\/(?!.*\.\.)[A-Za-z0-9._\-/@+]{1,180}\.(js|mjs|cjs)$/),
  z
    .string()
    .max(80)
    .regex(/^node:[a-z_/]{1,70}$/),
  z.literal('<external>'),
  z.literal('<anonymous>'),
  z.literal('native'),
])

/** The chunk id posthog-cli injects into each bundled file (`//# chunkId=`), so PostHog can find its source map. */
export const ChunkId = z.string().regex(/^[0-9A-Fa-f-]{8,64}$/)

/** The only string schemas allowed anywhere in a crash payload, on top of analytics' ALLOWED_STRINGS. */
export const CRASH_ALLOWED_STRINGS: readonly z.ZodType[] = [ErrorType, ...FrameFile.options.filter((o) => o instanceof z.ZodString), ChunkId]

const Frame = z.strictObject({
  platform: z.enum(['node:javascript', 'web:javascript']),
  filename: FrameFile,
  /** Always '?': a function name could come from data (a computed key). PostHog names it from the source map. */
  function: z.literal('?'),
  lineno: z.number().int().min(0).max(10_000_000).optional(),
  colno: z.number().int().min(0).max(10_000_000).optional(),
  in_app: z.boolean(),
  chunk_id: ChunkId.optional(),
})
export type Frame = z.infer<typeof Frame>

const Exception = z.strictObject({
  type: ErrorType,
  /** The error's class, worked out on this computer, or why a process died. Never the message. */
  value: z.enum([...ERROR_CLASSES, ...NATIVE_REASONS]),
  mechanism: z.strictObject({
    type: z.enum(MECHANISMS),
    handled: z.literal(false),
    synthetic: z.boolean(),
  }),
  stacktrace: z.strictObject({ type: z.literal('raw'), frames: z.array(Frame).max(50) }).optional(),
})

/** One crash as it goes over the wire (one item of PostHog's /batch/ body). */
export const CrashWireEvent = z.strictObject({
  event: z.literal('$exception'),
  /** A random id made for this run of the app only. Not saved, not the analytics install id. */
  distinct_id: InstallId,
  timestamp: Timestamp,
  properties: z.strictObject({
    app_version: AppVersion,
    os: z.enum(PLATFORMS),
    arch: z.enum(ARCHS),
    process: z.enum(CRASH_PROCESSES),
    $exception_list: z.array(Exception).length(1),
    $exception_level: z.enum(['fatal', 'error']),
    $process_person_profile: z.literal(false),
    $geoip_disable: z.literal(true),
  }),
})
export type CrashWireEvent = z.infer<typeof CrashWireEvent>
