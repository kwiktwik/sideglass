package app.sideglass.audit.core

import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.io.OutputStream

internal data class Head(
    val raw: ByteArray,
    val start: String,
    val headers: List<Pair<String, String>>,
)

internal sealed interface BodyKind {
    data object None : BodyKind
    data class Length(val n: Long) : BodyKind
    data object Chunked : BodyKind
    data object UntilClose : BodyKind
}

internal data class BodyBytes(val stored: ByteArray, val size: Int, val truncated: Boolean)

/** Reads and forwards one HTTP message. The stored body is capped; the rest is still forwarded. */
internal object Http {
    fun readHead(input: InputStream, max: Int = 256 * 1024): Head? {
        val raw = ByteArrayOutputStream()
        val tail = ByteArray(4)
        var filled = 0
        while (raw.size() < max) {
            val b = input.read()
            if (b < 0) return if (raw.size() == 0) null else throw java.io.EOFException("headers ended early")
            raw.write(b)
            tail[filled % 4] = b.toByte()
            filled++
            if (filled >= 4 && headerEnded(tail, filled)) {
                return parseHead(raw.toByteArray())
            }
        }
        throw java.io.IOException("headers too large")
    }

    fun parseHead(raw: ByteArray): Head {
        val text = raw.toString(Charsets.ISO_8859_1)
        val lines = text.split("\r\n", "\n")
        val start = lines.firstOrNull { it.isNotEmpty() } ?: throw java.io.IOException("empty http message")
        val headers = mutableListOf<Pair<String, String>>()
        for (line in lines.drop(1)) {
            if (line.isEmpty()) continue
            val colon = line.indexOf(':')
            if (colon <= 0) continue
            headers += line.substring(0, colon).trim() to line.substring(colon + 1).trim()
        }
        return Head(raw, start, headers)
    }

    fun requestParts(start: String): Triple<String, String, String> {
        val parts = start.split(' ')
        if (parts.size < 2) throw java.io.IOException("bad request line")
        val version = if (parts.size >= 3) parts[2] else "HTTP/1.1"
        return Triple(parts[0], parts[1], version.removePrefix("HTTP/"))
    }

    fun statusParts(start: String): Triple<String, Int, String> {
        val parts = start.split(' ', limit = 3)
        if (parts.size < 2) throw java.io.IOException("bad status line")
        val version = parts[0].removePrefix("HTTP/")
        val status = parts[1].toIntOrNull() ?: throw java.io.IOException("bad status")
        val text = if (parts.size == 3) parts[2] else ""
        return Triple(version, status, text)
    }

    fun bodyKind(headers: List<Pair<String, String>>, request: Boolean, method: String?, status: Int?): BodyKind {
        if (!request && (status == 204 || status == 304 || (status != null && status < 200) || method == "HEAD")) {
            return BodyKind.None
        }
        val encoding = header(headers, "transfer-encoding")
        if (encoding != null && encoding.contains("chunked", ignoreCase = true)) return BodyKind.Chunked
        val length = header(headers, "content-length")?.toLongOrNull()
        if (length != null) return BodyKind.Length(length)
        if (!request) return BodyKind.UntilClose
        return BodyKind.None
    }

    fun streamBody(input: InputStream, output: OutputStream?, kind: BodyKind, storeLimit: Int): BodyBytes {
        val stored = ByteArrayOutputStream()
        var size = 0
        var truncated = false
        fun take(buf: ByteArray, off: Int, len: Int) {
            size += len
            if (stored.size() < storeLimit) {
                val room = storeLimit - stored.size()
                val n = minOf(room, len)
                if (n > 0) stored.write(buf, off, n)
                if (n < len) truncated = true
            } else if (len > 0) {
                truncated = true
            }
        }
        when (kind) {
            BodyKind.None -> Unit
            is BodyKind.Length -> {
                var left = kind.n
                val buf = ByteArray(8192)
                while (left > 0) {
                    val n = input.read(buf, 0, minOf(buf.size.toLong(), left).toInt())
                    if (n < 0) break
                    output?.write(buf, 0, n)
                    take(buf, 0, n)
                    left -= n
                }
            }
            BodyKind.Chunked -> streamChunked(input, output, ::take)
            BodyKind.UntilClose -> {
                val buf = ByteArray(8192)
                while (true) {
                    val n = input.read(buf)
                    if (n < 0) break
                    output?.write(buf, 0, n)
                    take(buf, 0, n)
                }
            }
        }
        output?.flush()
        return BodyBytes(stored.toByteArray(), size, truncated)
    }

    fun header(headers: List<Pair<String, String>>, name: String): String? =
        headers.firstOrNull { it.first.equals(name, ignoreCase = true) }?.second

    /** Host name from the Host header (without its port, IPv6 brackets removed), or [fallback]. */
    fun hostOf(headers: List<Pair<String, String>>, fallback: String): String {
        val value = header(headers, "host")?.trim()
        if (value.isNullOrEmpty()) return fallback
        val host = when {
            value.startsWith("[") -> value.substringAfter('[').substringBefore(']')
            value.count { it == ':' } > 1 -> value // bare IPv6, no port
            else -> value.substringBefore(':')
        }
        return host.ifEmpty { fallback }
    }

    /**
     * URL origin for a call that reached [port]. The port comes from the connection, not the
     * Host header, and is left out only when it is the scheme's default.
     */
    fun origin(tls: Boolean, host: String, port: Int): String {
        val scheme = if (tls) "https" else "http"
        val name = if (host.contains(':') && !host.startsWith("[")) "[$host]" else host
        val default = if (tls) 443 else 80
        return if (port == default || port <= 0) "$scheme://$name" else "$scheme://$name:$port"
    }

    private fun streamChunked(input: InputStream, output: OutputStream?, take: (ByteArray, Int, Int) -> Unit) {
        while (true) {
            val line = readLine(input)
            output?.write(line)
            val sizeText = line.toString(Charsets.ISO_8859_1).substringBefore(';').trim()
            val size = sizeText.toIntOrNull(16) ?: throw java.io.IOException("bad chunk size")
            if (size == 0) {
                while (true) {
                    val trailer = readLine(input)
                    output?.write(trailer)
                    if (trailer.size <= 2) break
                }
                break
            }
            var left = size
            val buf = ByteArray(8192)
            while (left > 0) {
                val n = input.read(buf, 0, minOf(buf.size, left))
                if (n < 0) throw java.io.EOFException("chunk ended early")
                output?.write(buf, 0, n)
                take(buf, 0, n)
                left -= n
            }
            val crlf = readFully(input, 2)
            output?.write(crlf)
        }
    }

    private fun readLine(input: InputStream): ByteArray {
        val out = ByteArrayOutputStream()
        while (out.size() < 64 * 1024) {
            val b = input.read()
            if (b < 0) throw java.io.EOFException("line ended early")
            out.write(b)
            if (b == '\n'.code) return out.toByteArray()
        }
        throw java.io.IOException("line too long")
    }

    private fun readFully(input: InputStream, n: Int): ByteArray {
        val out = ByteArray(n)
        var off = 0
        while (off < n) {
            val r = input.read(out, off, n - off)
            if (r < 0) throw java.io.EOFException()
            off += r
        }
        return out
    }

    private fun headerEnded(tail: ByteArray, filled: Int): Boolean {
        // tail is a ring of the last bytes. Check the last four for \r\n\r\n or the last two for \n\n.
        fun at(back: Int) = tail[(filled - back) % 4].toInt() and 0xff
        if (filled >= 4 && at(4) == 13 && at(3) == 10 && at(2) == 13 && at(1) == 10) return true
        if (filled >= 2 && at(2) == 10 && at(1) == 10) return true
        return false
    }
}
