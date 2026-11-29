import { presentBody } from './protobody'
import type { ProtoSchema } from './schema'

/** One WebSocket message, as the UI and the `ws_frames` tool show it. */
export interface WsFrame {
  /** Position in the connection, counting from 1. Gaps mean older frames were dropped. */
  n: number
  /** `out` left the phone, `in` came from the server. */
  direction: 'out' | 'in'
  at: number
  size: number
  binary: boolean
  /** JSON pretty-printed, text as sent, protobuf as field numbers, other binary as a hex head. */
  body: string
  /** Raw payload of binary frames up to 256 KB, so a loaded .proto can decode it. Not sent to the window. */
  bytes?: Buffer
}

export const MAX_FRAMES_PER_CONNECTION = 500
const MAX_TEXT = 64 * 1024
const MAX_BYTES = 256 * 1024

/** Decode one message. A binary frame shows as protobuf when it parses as a message. */
export function makeFrame(n: number, direction: 'out' | 'in', at: number, content: Uint8Array, binary: boolean): WsFrame {
  const buf = Buffer.from(content.buffer, content.byteOffset, content.byteLength)
  const frame: WsFrame = { n, direction, at, size: buf.length, binary, body: '' }
  if (binary) {
    if (buf.length <= MAX_BYTES) frame.bytes = buf
    frame.body = binaryBody(buf)
  } else {
    frame.body = clipText(prettyJson(buf.toString('utf8')))
  }
  return frame
}

function binaryBody(buf: Buffer): string {
  if (buf.length === 0) return '(empty)'
  if (buf.length > MAX_BYTES) return `<${buf.length} bytes, too large to show>`
  const asProto = presentBody(buf, 'application/x-protobuf').text
  // Anything can parse as a few fields; accept it only when it reads as a message.
  if (asProto && !asProto.startsWith('<') && /^\d+: /.test(asProto)) return clipText(asProto)
  const text = presentBody(buf, '').text
  if (text && !text.startsWith('<')) return clipText(prettyJson(text))
  return `<binary, ${buf.length} bytes> ${buf.subarray(0, 48).toString('hex')}${buf.length > 48 ? '…' : ''}`
}

function prettyJson(text: string): string {
  const t = text.trim()
  if (!t.startsWith('{') && !t.startsWith('[')) return text
  try {
    return JSON.stringify(JSON.parse(t), null, 2)
  } catch {
    return text
  }
}

function clipText(text: string): string {
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}\n… (${text.length - MAX_TEXT} more characters)` : text
}

/** Append, dropping the oldest frames beyond the cap. Returns how many were dropped. */
export function pushFrame(frames: WsFrame[], frame: WsFrame, max = MAX_FRAMES_PER_CONNECTION): number {
  frames.push(frame)
  const extra = frames.length - max
  if (extra > 0) frames.splice(0, extra)
  return Math.max(0, extra)
}

/** Frames for the window or an agent: raw bytes dropped, or re-decoded by message type. */
export function presentFrames(
  frames: WsFrame[],
  options: { schema?: ProtoSchema; messageType?: string; direction?: 'out' | 'in'; limit?: number } = {},
): Omit<WsFrame, 'bytes'>[] {
  const rows = frames.filter((f) => !options.direction || f.direction === options.direction)
  const shown = options.limit ? rows.slice(-options.limit) : rows
  return shown.map(({ bytes, ...rest }) => {
    if (bytes && options.schema && options.messageType) {
      try {
        return { ...rest, body: options.schema.decode(bytes, '', options.messageType) }
      } catch {
        // Not that message type: keep the schema-less view.
      }
    }
    return rest
  })
}
