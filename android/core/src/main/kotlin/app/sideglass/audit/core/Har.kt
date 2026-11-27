package app.sideglass.audit.core

import java.net.URI
import java.util.Base64

/** HAR 1.2, so a saved audit opens in Chrome DevTools, Charles, or Insomnia. */
object Har {
    fun write(calls: List<CapturedCall>, version: String = "0.1.0"): String {
        val entries = calls.map { call ->
            val query = queryOf(call.url)
            Json.obj(
                "startedDateTime" to Json.str(iso(call.startedAt)),
                "time" to Json.int(call.durationMs),
                "request" to Json.obj(
                    "method" to Json.str(call.method),
                    "url" to Json.str(call.url),
                    "httpVersion" to Json.str(if (call.httpVersion.startsWith("HTTP")) call.httpVersion else "HTTP/${call.httpVersion}"),
                    "headers" to headerList(call.requestHeaders),
                    "queryString" to Json.arr(query),
                    "cookies" to Json.arr(emptyList()),
                    "headersSize" to Json.int(-1),
                    "bodySize" to Json.int(call.requestBodySize.toLong()),
                    "postData" to postData(call),
                ),
                "response" to Json.obj(
                    "status" to Json.int((call.status ?: 0).toLong()),
                    "statusText" to Json.str(call.statusText),
                    "httpVersion" to Json.str(if (call.httpVersion.startsWith("HTTP")) call.httpVersion else "HTTP/${call.httpVersion}"),
                    "headers" to headerList(call.responseHeaders),
                    "cookies" to Json.arr(emptyList()),
                    "content" to content(call),
                    "redirectURL" to Json.str(""),
                    "headersSize" to Json.int(-1),
                    "bodySize" to Json.int(if (call.responseBodySize == 0 && call.status == null) -1 else call.responseBodySize.toLong()),
                ),
                "cache" to Json.obj(),
                "timings" to Json.obj(
                    "send" to Json.int(0),
                    "wait" to Json.int(call.durationMs),
                    "receive" to Json.int(0),
                ),
                "_sideglass" to Json.obj(
                    "app" to (call.app?.let { Json.str(it) } ?: Json.Nil),
                    "error" to (call.error?.let { Json.str(it) } ?: Json.Nil),
                    "requestTruncated" to Json.bool(call.requestTruncated),
                    "responseTruncated" to Json.bool(call.responseTruncated),
                    "requestDecodedFrom" to (call.requestEncoding?.let { Json.str(it) } ?: Json.Nil),
                    "responseDecodedFrom" to (call.responseEncoding?.let { Json.str(it) } ?: Json.Nil),
                ),
            )
        }
        return Json.obj(
            "log" to Json.obj(
                "version" to Json.str("1.2"),
                "creator" to Json.obj("name" to Json.str("sideglass-audit"), "version" to Json.str(version)),
                "entries" to Json.arr(entries),
            ),
        ).render(pretty = true)
    }

    private fun headerList(headers: List<Pair<String, String>>) =
        Json.arr(headers.map { (name, value) -> Json.obj("name" to Json.str(name), "value" to Json.str(value)) })

    private fun postData(call: CapturedCall): Json {
        if (call.requestBody.isEmpty() && call.requestBodySize == 0) return Json.Nil
        val mime = mime(call.requestHeaders)
        return if (Bodies.isText(call.requestBody)) {
            Json.obj("mimeType" to Json.str(mime), "text" to Json.str(Bodies.text(call.requestBody)))
        } else {
            Json.obj(
                "mimeType" to Json.str(mime),
                "text" to Json.str(Base64.getEncoder().encodeToString(call.requestBody)),
                "encoding" to Json.str("base64"),
            )
        }
    }

    private fun content(call: CapturedCall): Json {
        val mime = mime(call.responseHeaders)
        val base = mutableListOf<Pair<String, Json>>(
            // HAR content.size is the decoded length; bodySize keeps the bytes on the wire.
            "size" to Json.int(if (call.responseEncoding != null) call.responseBody.size.toLong() else call.responseBodySize.toLong()),
            "mimeType" to Json.str(mime),
        )
        if (call.responseBody.isEmpty()) return Json.Obj(base)
        return if (Bodies.isText(call.responseBody)) {
            Json.Obj(base + ("text" to Json.str(Bodies.text(call.responseBody))))
        } else {
            Json.Obj(
                base + listOf(
                    "text" to Json.str(Base64.getEncoder().encodeToString(call.responseBody)),
                    "encoding" to Json.str("base64"),
                ),
            )
        }
    }

    private fun mime(headers: List<Pair<String, String>>): String =
        headers.firstOrNull { it.first.equals("content-type", ignoreCase = true) }?.second ?: ""

    private fun queryOf(url: String): List<Json> = try {
        val q = URI(url).rawQuery ?: return emptyList()
        q.split('&').filter { it.isNotEmpty() }.map { part ->
            val name = part.substringBefore('=')
            val value = part.substringAfter('=', "")
            Json.obj("name" to Json.str(name), "value" to Json.str(value))
        }
    } catch (_: Exception) {
        emptyList()
    }

    private fun iso(epochMs: Long): String = java.time.Instant.ofEpochMilli(epochMs).toString()
}
