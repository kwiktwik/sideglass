package app.sideglass.audit.core

import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL
import java.net.URLEncoder

/** Where "Upload to lab" sends an audit. The Access pair is a Cloudflare Access service token. */
data class LabServer(
    val url: String,
    val token: String,
    val accessId: String = "",
    val accessSecret: String = "",
) {
    /** Never print the token or the Access secret. */
    override fun toString() = "LabServer($url)"
}

/** What the lab answers after it stores an audit. [link] is the page to open. */
data class LabUpload(val id: String, val link: String)

class LabException(message: String) : IOException(message)

/** Talks to a self-hosted Sideglass lab: `POST {url}/api/audits?name=…` with the export zip as the body. */
object Lab {
    private const val CONNECT_TIMEOUT_MS = 15_000
    private const val READ_TIMEOUT_MS = 120_000
    private const val ERROR_LIMIT = 300

    /**
     * The lab URL as it is saved: trimmed, without a trailing slash. HTTPS, or HTTP for this phone
     * itself (localhost, through `adb reverse`) or an emulator's host (10.0.2.2). Throws with a message to show.
     */
    fun normalize(raw: String): String {
        val text = raw.trim().trimEnd('/')
        if (text.isEmpty()) throw IllegalArgumentException("Enter the lab URL.")
        val uri = runCatching { URI(text) }.getOrNull()
        val scheme = uri?.scheme?.lowercase()
        val host = uri?.host
        if (uri == null || scheme == null || host.isNullOrEmpty()) {
            throw IllegalArgumentException("Enter a full URL, like https://lab.example.com.")
        }
        if (scheme != "https" && scheme != "http") throw IllegalArgumentException("The lab URL must start with https://.")
        if (scheme == "http" && !local(host)) {
            throw IllegalArgumentException("Use https://. Plain http:// works only for localhost (adb reverse) and 10.0.2.2 (an emulator's computer).")
        }
        if (uri.rawUserInfo != null || uri.rawQuery != null || uri.rawFragment != null) {
            throw IllegalArgumentException("Leave out the user name, query and # part of the lab URL.")
        }
        return text
    }

    /**
     * Hosts where plain HTTP never leaves this phone or its computer. Must match the cleartext
     * domains in res/xml/network_security_config.xml. A LAN address would send the token in clear.
     */
    fun local(host: String): Boolean =
        host.lowercase().removePrefix("[").removeSuffix("]") in setOf("localhost", "127.0.0.1", "::1", "10.0.2.2")

    /** A problem with the saved settings, or null when an upload can go. */
    fun problem(server: LabServer): String? {
        runCatching { normalize(server.url) }.onFailure { return it.message }
        if (server.token.isBlank()) return "Enter the lab token."
        if (server.accessId.isBlank() != server.accessSecret.isBlank()) {
            return "Fill in both the Access client ID and secret, or neither."
        }
        return null
    }

    fun uploadUrl(base: String, name: String): String =
        normalize(base) + "/api/audits?name=" + URLEncoder.encode(name, "UTF-8").replace("+", "%20")

    fun headers(server: LabServer): List<Pair<String, String>> = buildList {
        add("Authorization" to "Bearer ${server.token.trim()}")
        add("Content-Type" to "application/zip")
        if (server.accessId.isNotBlank() && server.accessSecret.isNotBlank()) {
            add("CF-Access-Client-Id" to server.accessId.trim())
            add("CF-Access-Client-Secret" to server.accessSecret.trim())
        }
    }

    /** Reads `{"id": "...", "url": "/audits/<id>/"}` and joins the url to the lab URL. */
    fun parseResponse(base: String, body: String): LabUpload {
        val json = runCatching { Json.parse(body) as Json.Obj }.getOrNull()
            ?: throw LabException("The lab answered with something other than JSON.")
        fun text(name: String) = (json.fields.firstOrNull { it.first == name }?.second as? Json.Str)?.value
        val id = text("id").orEmpty()
        val path = text("url")?.takeIf { it.isNotBlank() } ?: throw LabException("The lab did not say where the audit is.")
        return LabUpload(id, link(base, path))
    }

    fun link(base: String, path: String): String {
        if (path.startsWith("https://") || path.startsWith("http://")) return path
        return normalize(base) + if (path.startsWith("/")) path else "/$path"
    }

    /** The message for a non-2xx answer. The lab sends plain text. A Cloudflare page is HTML. */
    fun describe(status: Int, body: String, location: String?): String {
        if (status in 300..399) {
            return "The lab redirected to ${location ?: "another page"}. If it is behind Cloudflare Access, add an Access client ID and secret."
        }
        val text = body.trim()
        val plain = text.isNotEmpty() && !text.startsWith("<")
        val detail = if (plain) ": " + text.take(ERROR_LIMIT) else "."
        val hint = if (!plain && (status == 401 || status == 403)) " Check the token, and the Access client ID and secret." else ""
        return "The lab answered $status$detail$hint"
    }

    /**
     * Streams [zip] to the lab and returns where it can be opened. Blocks: call it off the main thread.
     * [progress] gets bytes sent and the total.
     */
    fun upload(server: LabServer, zip: File, name: String, progress: (Long, Long) -> Unit = { _, _ -> }): LabUpload {
        problem(server)?.let { throw LabException(it) }
        val base = normalize(server.url)
        val total = zip.length()
        val connection = URL(uploadUrl(base, name)).openConnection() as HttpURLConnection
        try {
            connection.requestMethod = "POST"
            connection.doOutput = true
            connection.connectTimeout = CONNECT_TIMEOUT_MS
            connection.readTimeout = READ_TIMEOUT_MS
            // A redirect would turn the POST into a GET of a login page. Report it instead.
            connection.instanceFollowRedirects = false
            connection.useCaches = false
            connection.setFixedLengthStreamingMode(total)
            for ((key, value) in headers(server)) connection.setRequestProperty(key, value)
            // The lab may refuse early (wrong token) and close while the body is still going.
            // Then its answer says more than the broken pipe, so read it before giving up.
            val sendError = runCatching {
                connection.outputStream.use { out ->
                    zip.inputStream().use { input ->
                        val buffer = ByteArray(64 * 1024)
                        var sent = 0L
                        progress(0, total)
                        while (true) {
                            val n = input.read(buffer)
                            if (n < 0) break
                            out.write(buffer, 0, n)
                            sent += n
                            progress(sent, total)
                        }
                    }
                }
            }.exceptionOrNull()
            val status = runCatching { connection.responseCode }.getOrElse { throw sendError ?: it }
            val stream = if (status in 200..299) connection.inputStream else connection.errorStream
            val body = stream?.use { readUpTo(it, 64 * 1024) }.orEmpty()
            if (status !in 200..299) throw LabException(describe(status, body, connection.getHeaderField("Location")))
            return parseResponse(base, body)
        } finally {
            connection.disconnect()
        }
    }

    // InputStream.readNBytes needs API 33. The app runs from API 26.
    private fun readUpTo(input: java.io.InputStream, limit: Int): String {
        val out = java.io.ByteArrayOutputStream()
        val buffer = ByteArray(8192)
        while (out.size() < limit) {
            val n = input.read(buffer, 0, minOf(buffer.size, limit - out.size()))
            if (n < 0) break
            out.write(buffer, 0, n)
        }
        return out.toString("UTF-8")
    }
}
