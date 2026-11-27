package app.sideglass.audit.core

import java.util.Base64
import java.util.UUID
import java.util.zip.GZIPInputStream

data class CapturedCall(
    val id: String = UUID.randomUUID().toString(),
    val startedAt: Long,
    val durationMs: Long,
    val method: String,
    val url: String,
    val status: Int?,
    val statusText: String,
    val httpVersion: String,
    val requestHeaders: List<Pair<String, String>>,
    val responseHeaders: List<Pair<String, String>>,
    val requestBody: ByteArray,
    val responseBody: ByteArray,
    val requestBodySize: Int,
    val responseBodySize: Int,
    val requestTruncated: Boolean,
    val responseTruncated: Boolean,
    val app: String?,
    val error: String?,
    /** Content-Encoding the stored request body was decoded from, or null when stored as sent. */
    val requestEncoding: String? = null,
    /** Content-Encoding the stored response body was decoded from, or null when stored as received. */
    val responseEncoding: String? = null,
) {
    fun toJson(): Json = Json.obj(
        "type" to Json.str("call"),
        "id" to Json.str(id),
        "startedAt" to Json.int(startedAt),
        "durationMs" to Json.int(durationMs),
        "method" to Json.str(method),
        "url" to Json.str(url),
        "status" to (status?.let { Json.int(it.toLong()) } ?: Json.Nil),
        "statusText" to Json.str(statusText),
        "httpVersion" to Json.str(httpVersion),
        "requestHeaders" to headersJson(requestHeaders),
        "responseHeaders" to headersJson(responseHeaders),
        "requestBody" to bodyJson(requestBody),
        "responseBody" to bodyJson(responseBody),
        "requestBodySize" to Json.int(requestBodySize.toLong()),
        "responseBodySize" to Json.int(responseBodySize.toLong()),
        "requestTruncated" to Json.bool(requestTruncated),
        "responseTruncated" to Json.bool(responseTruncated),
        "app" to (app?.let { Json.str(it) } ?: Json.Nil),
        "error" to (error?.let { Json.str(it) } ?: Json.Nil),
        "requestEncoding" to (requestEncoding?.let { Json.str(it) } ?: Json.Nil),
        "responseEncoding" to (responseEncoding?.let { Json.str(it) } ?: Json.Nil),
    )

    companion object {
        fun fromJson(json: Json): CapturedCall {
            val o = json as Json.Obj
            return CapturedCall(
                id = o.str("id"),
                startedAt = o.long("startedAt"),
                durationMs = o.long("durationMs"),
                method = o.str("method"),
                url = o.str("url"),
                status = o.longOrNull("status")?.toInt(),
                statusText = o.str("statusText"),
                httpVersion = o.str("httpVersion"),
                requestHeaders = o.headers("requestHeaders"),
                responseHeaders = o.headers("responseHeaders"),
                requestBody = o.body("requestBody"),
                responseBody = o.body("responseBody"),
                requestBodySize = o.long("requestBodySize").toInt(),
                responseBodySize = o.long("responseBodySize").toInt(),
                requestTruncated = o.bool("requestTruncated"),
                responseTruncated = o.bool("responseTruncated"),
                app = o.strOrNull("app"),
                error = o.strOrNull("error"),
                requestEncoding = o.strOrNull("requestEncoding"),
                responseEncoding = o.strOrNull("responseEncoding"),
            )
        }
    }
}

data class CapturedConnect(
    val id: String = UUID.randomUUID().toString(),
    val startedAt: Long,
    val host: String,
    val ip: String,
    val port: Int,
    val protocol: String,
    val tls: Boolean,
    val quic: Boolean = false,
    val app: String?,
    val error: String?,
) {
    fun toJson(): Json = Json.obj(
        "type" to Json.str("connect"),
        "id" to Json.str(id),
        "startedAt" to Json.int(startedAt),
        "host" to Json.str(host),
        "ip" to Json.str(ip),
        "port" to Json.int(port.toLong()),
        "protocol" to Json.str(protocol),
        "tls" to Json.bool(tls),
        "quic" to Json.bool(quic),
        "app" to (app?.let { Json.str(it) } ?: Json.Nil),
        "error" to (error?.let { Json.str(it) } ?: Json.Nil),
    )

    companion object {
        fun fromJson(json: Json): CapturedConnect {
            val o = json as Json.Obj
            return CapturedConnect(
                id = o.str("id"),
                startedAt = o.long("startedAt"),
                host = o.str("host"),
                ip = o.str("ip"),
                port = o.long("port").toInt(),
                protocol = o.str("protocol"),
                tls = o.bool("tls"),
                quic = o.bool("quic"),
                app = o.strOrNull("app"),
                error = o.strOrNull("error"),
            )
        }
    }
}

object Bodies {
    const val STORE_LIMIT = 256 * 1024

    fun isText(bytes: ByteArray): Boolean {
        if (bytes.isEmpty()) return true
        var odd = 0
        for (b in bytes) {
            val c = b.toInt() and 0xff
            if (c == 0) return false
            if (c < 9 || (c in 14..31)) odd++
        }
        return odd * 20 <= bytes.size
    }

    fun text(bytes: ByteArray): String = bytes.toString(Charsets.UTF_8)

    class Decoded(val bytes: ByteArray, val headers: List<Pair<String, String>>, val decodedFrom: String?)

    /**
     * Decode a gzip or deflate body for the audit view. When the body is decoded the
     * Content-Encoding header is dropped from the stored headers, so the stored body and its
     * headers agree (HAR importers would otherwise try to decode it again), and [Decoded.decodedFrom]
     * records the wire encoding. A truncated capture, brotli, or a body that fails to decode is left as-is.
     */
    fun decode(headers: List<Pair<String, String>>, bytes: ByteArray, truncated: Boolean): Decoded {
        val kept = Decoded(bytes, headers, null)
        if (truncated || bytes.isEmpty()) return kept
        val encoding = headers.firstOrNull { it.first.equals("content-encoding", ignoreCase = true) }?.second?.trim()?.lowercase()
            ?: return kept
        val decoded = try {
            when (encoding) {
                "gzip", "x-gzip" -> GZIPInputStream(bytes.inputStream()).use { it.readBytes() }
                "deflate" -> inflate(bytes, raw = false) ?: inflate(bytes, raw = true)
                else -> null
            }
        } catch (_: Exception) {
            null
        } ?: return kept
        val rest = headers.filterNot { it.first.equals("content-encoding", ignoreCase = true) }
        return Decoded(decoded, rest, encoding)
    }

    private fun inflate(bytes: ByteArray, raw: Boolean): ByteArray? = try {
        java.util.zip.InflaterInputStream(bytes.inputStream(), java.util.zip.Inflater(raw)).use { it.readBytes() }
    } catch (_: Exception) {
        null
    }

    fun present(bytes: ByteArray, truncated: Boolean): String {
        if (bytes.isEmpty()) return ""
        val text = if (isText(bytes)) text(bytes) else "Binary, ${bytes.size} bytes"
        return if (truncated) "$text\n\nTruncated. The full body was forwarded and was larger than this capture." else text
    }
}

private fun headersJson(headers: List<Pair<String, String>>) = Json.arr(
    headers.map { (n, v) -> Json.obj("name" to Json.str(n), "value" to Json.str(v)) },
)

private fun bodyJson(bytes: ByteArray): Json = when {
    bytes.isEmpty() -> Json.Nil
    Bodies.isText(bytes) -> Json.obj("text" to Json.str(Bodies.text(bytes)))
    else -> Json.obj("base64" to Json.str(Base64.getEncoder().encodeToString(bytes)))
}

private fun Json.Obj.field(name: String): Json? = fields.firstOrNull { it.first == name }?.second

private fun Json.Obj.str(name: String): String = (field(name) as Json.Str).value

private fun Json.Obj.strOrNull(name: String): String? = (field(name) as? Json.Str)?.value

private fun Json.Obj.long(name: String): Long = (field(name) as Json.Num).raw.toLong()

private fun Json.Obj.longOrNull(name: String): Long? = (field(name) as? Json.Num)?.raw?.toLong()

private fun Json.Obj.bool(name: String): Boolean = (field(name) as Json.Bool).value

private fun Json.Obj.headers(name: String): List<Pair<String, String>> {
    val arr = field(name) as? Json.Arr ?: return emptyList()
    return arr.items.map { item ->
        val o = item as Json.Obj
        o.str("name") to o.str("value")
    }
}

private fun Json.Obj.body(name: String): ByteArray {
    val value = field(name)
    val o = value as? Json.Obj ?: return ByteArray(0)
    o.strOrNull("text")?.let { return it.toByteArray(Charsets.UTF_8) }
    o.strOrNull("base64")?.let { return Base64.getDecoder().decode(it) }
    return ByteArray(0)
}
