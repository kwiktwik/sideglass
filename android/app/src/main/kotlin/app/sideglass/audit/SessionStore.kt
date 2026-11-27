package app.sideglass.audit

import app.sideglass.audit.core.CapturedCall
import app.sideglass.audit.core.CapturedConnect
import app.sideglass.audit.core.Har
import app.sideglass.audit.core.Json
import java.io.File
import java.io.FileOutputStream
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

data class Summary(
    val id: String,
    val startedAt: Long,
    val endedAt: Long,
    val decrypt: Boolean,
    val calls: Int,
    val video: Boolean,
)

class SessionStore(private val root: File) {
    private val lock = Any()

    init {
        root.mkdirs()
    }

    fun create(id: String, decrypt: Boolean, startedAt: Long) {
        val dir = dir(id)
        writeMeta(dir, id, startedAt, 0, decrypt, 0, false)
    }

    fun append(id: String, json: Json) {
        val file = File(dir(id), "events.jsonl")
        synchronized(lock) { file.appendText(json.render() + "\n") }
    }

    fun finish(id: String, endedAt: Long, video: Boolean) {
        val dir = dir(id)
        val rows = loadRows(id)
        val calls = rows.mapNotNull { (it as? Row.Call)?.call }
        File(dir, "session.har").writeText(Har.write(calls))
        val started = readMeta(dir)?.startedAt ?: endedAt
        val decrypt = readMeta(dir)?.decrypt ?: false
        writeMeta(dir, id, started, endedAt, decrypt, calls.size, video && File(dir, "screen.mp4").let { it.exists() && it.length() > 0 })
    }

    fun list(): List<Summary> = root.listFiles()?.mapNotNull { readMeta(it) }?.sortedByDescending { it.startedAt } ?: emptyList()

    /**
     * Rows of a saved audit, one per connection or call. A later line with the same id and start
     * time updates the earlier row in place (a connection gains its TLS host or an error).
     * Audits saved before connections were logged once hold such duplicate lines too.
     */
    fun loadRows(id: String): List<Row> {
        val file = File(dir(id), "events.jsonl")
        if (!file.exists()) return emptyList()
        return dedupe(parseLines(file.readLines()))
    }

    private fun parseLines(lines: List<String>): List<Row> {
        return lines.mapNotNull { line ->
            if (line.isBlank()) return@mapNotNull null
            val json = runCatching { Json.parse(line) as Json.Obj }.getOrNull() ?: return@mapNotNull null
            when ((json.field("type") as? Json.Str)?.value) {
                "call" -> runCatching { Row.Call(CapturedCall.fromJson(json)) }.getOrNull()
                "connect" -> runCatching { Row.Connect(CapturedConnect.fromJson(json)) }.getOrNull()
                else -> null
            }
        }
    }

    fun meta(id: String): Summary? = readMeta(dir(id))

    /** Sessions left "in progress" by a process that died mid-audit. */
    fun unfinished(): List<Summary> = list().filter { it.endedAt == 0L }

    fun video(id: String): File? = File(dir(id), "screen.mp4").takeIf { it.exists() && it.length() > 0 }

    /** Zips the audit into [name] in its folder. Export and Upload use different names, so one never truncates the other's file. */
    fun zip(id: String, name: String = "audit.zip"): File {
        val dir = dir(id)
        if (!File(dir, "session.har").exists()) finish(id, System.currentTimeMillis(), video(id) != null)
        require(name.matches(Regex("[0-9A-Za-z_-]+\\.zip"))) { "bad zip name" }
        val zip = File(dir, name)
        ZipOutputStream(FileOutputStream(zip)).use { out ->
            for (name in listOf("session.har", "events.jsonl", "meta.json", "screen.mp4")) {
                val file = File(dir, name)
                if (!file.exists() || file.length() == 0L) continue
                out.putNextEntry(ZipEntry(name))
                file.inputStream().use { it.copyTo(out) }
                out.closeEntry()
            }
        }
        return zip
    }

    fun delete(id: String) {
        dir(id).deleteRecursively()
    }

    fun dir(id: String): File {
        require(id.matches(Regex("[0-9A-Za-z_-]{1,64}"))) { "bad session id" }
        return File(root, id).apply { mkdirs() }
    }

    private fun writeMeta(dir: File, id: String, startedAt: Long, endedAt: Long, decrypt: Boolean, calls: Int, video: Boolean) {
        File(dir, "meta.json").writeText(
            Json.obj(
                "id" to Json.str(id),
                "startedAt" to Json.int(startedAt),
                "endedAt" to Json.int(endedAt),
                "decrypt" to Json.bool(decrypt),
                "calls" to Json.int(calls.toLong()),
                "video" to Json.bool(video),
            ).render(pretty = true),
        )
    }

    private fun readMeta(dir: File): Summary? {
        val file = File(dir, "meta.json")
        if (!file.exists()) return null
        val json = runCatching { Json.parse(file.readText()) as Json.Obj }.getOrNull() ?: return null
        return Summary(
            id = (json.field("id") as? Json.Str)?.value ?: dir.name,
            startedAt = (json.field("startedAt") as? Json.Num)?.raw?.toLongOrNull() ?: 0L,
            endedAt = (json.field("endedAt") as? Json.Num)?.raw?.toLongOrNull() ?: 0L,
            decrypt = (json.field("decrypt") as? Json.Bool)?.value ?: false,
            calls = (json.field("calls") as? Json.Num)?.raw?.toIntOrNull() ?: 0,
            video = (json.field("video") as? Json.Bool)?.value ?: false,
        )
    }
}

private fun Json.Obj.field(name: String): Json? = fields.firstOrNull { it.first == name }?.second

/** Keeps the first position of each row and the last value written for it. */
internal fun dedupe(rows: List<Row>): List<Row> {
    val byKey = LinkedHashMap<String, Row>()
    for (row in rows) byKey[row.key] = row
    return byKey.values.toList()
}
