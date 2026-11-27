package app.sideglass.audit

import android.app.Application
import android.app.NotificationChannel
import android.app.NotificationManager
import android.os.Build
import app.sideglass.audit.core.CapturedCall
import app.sideglass.audit.core.CapturedConnect
import app.sideglass.audit.core.Lab
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.update

class AuditApp : Application() {
    lateinit var store: SessionStore
    val live = LiveState()

    override fun onCreate() {
        super.onCreate()
        store = SessionStore(filesDir.resolve("sessions"))
        Lab.emulator = isEmulator()
        if (Build.VERSION.SDK_INT >= 26) {
            val channel = NotificationChannel(CHANNEL, "Audit", NotificationManager.IMPORTANCE_DEFAULT)
            channel.description = "Shows while an audit is recording"
            getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
        }
        val marker = filesDir.resolve("ca-mounted")
        if (marker.exists()) {
            Thread {
                val name = runCatching { marker.readText().trim() }.getOrDefault("")
                val removed = runCatching { SystemCa.removed(SystemCa.unmount(name)) }.getOrDefault(false)
                // Keep the marker when removal failed, so the next start tries again.
                if (removed) marker.delete()
                else live.error.value = SystemCa.STILL_MOUNTED
            }.apply { isDaemon = true }.start()
        }
        Thread {
            // A process that died mid-audit never wrote endedAt. Close those sessions out.
            for (session in store.unfinished()) {
                runCatching {
                    val events = store.dir(session.id).resolve("events.jsonl")
                    val end = if (events.exists()) events.lastModified() else session.startedAt
                    store.finish(session.id, maxOf(end, session.startedAt), store.video(session.id) != null)
                }
            }
        }.apply { isDaemon = true }.start()
    }

    companion object {
        const val CHANNEL = "audit"
    }
}

class LiveState {
    val running = MutableStateFlow(false)
    val starting = MutableStateFlow(false)
    val sessionId = MutableStateFlow<String?>(null)
    val startedAt = MutableStateFlow(0L)
    val decrypt = MutableStateFlow(false)
    val rows = MutableStateFlow<List<Row>>(emptyList())
    val foreground = MutableStateFlow<String?>(null)
    val error = MutableStateFlow<String?>(null)
    val video = MutableStateFlow(false)
    /** The audit is being torn down. [running] stays true until that finishes. */
    val stopping = MutableStateFlow(false)

    /** True from Start until the last audit's teardown has finished. */
    fun busy(): Boolean = running.value || starting.value || stopping.value

    fun reset(id: String, decryptOn: Boolean) {
        sessionId.value = id
        startedAt.value = System.currentTimeMillis()
        decrypt.value = decryptOn
        rows.value = emptyList()
        error.value = null
        video.value = false
        foreground.value = null
        starting.value = true
        running.value = false
        stopping.value = false
    }

    /** The live list keeps the latest [LIVE_LIMIT] rows. A finished audit is read from disk in full. */
    fun upsert(row: Row) {
        rows.update { list ->
            val index = list.indexOfFirst { it.key == row.key }
            val next = if (index < 0) list + row else list.toMutableList().apply { this[index] = row }
            next.takeLast(LIVE_LIMIT)
        }
    }

    companion object {
        const val LIVE_LIMIT = 2000
    }
}

sealed class Row {
    abstract val id: String
    abstract val at: Long

    /** Identity of a row in a session: one per call or connection. */
    val key: String get() = "$id@$at"

    data class Call(val call: CapturedCall) : Row() {
        override val id: String get() = call.id
        override val at: Long get() = call.startedAt
    }

    data class Connect(val connect: CapturedConnect) : Row() {
        override val id: String get() = connect.id
        override val at: Long get() = connect.startedAt
    }
}

/** Plain HTTP to 10.0.2.2 reaches the host computer only on an emulator. On a phone it is a LAN address. */
private fun isEmulator(): Boolean =
    Build.HARDWARE == "goldfish" || Build.HARDWARE == "ranchu" ||
        Build.FINGERPRINT.startsWith("generic") || Build.FINGERPRINT.startsWith("google/sdk_gphone")
