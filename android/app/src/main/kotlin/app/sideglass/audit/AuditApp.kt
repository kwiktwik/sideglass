package app.sideglass.audit

import android.app.Application
import android.app.NotificationChannel
import android.app.NotificationManager
import android.os.Build
import app.sideglass.audit.core.CapturedCall
import app.sideglass.audit.core.CapturedConnect
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.update

class AuditApp : Application() {
    lateinit var store: SessionStore
    val live = LiveState()

    override fun onCreate() {
        super.onCreate()
        store = SessionStore(filesDir.resolve("sessions"))
        if (Build.VERSION.SDK_INT >= 26) {
            val channel = NotificationChannel(CHANNEL, "Audit", NotificationManager.IMPORTANCE_DEFAULT)
            channel.description = "Shows while an audit is recording"
            getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
        }
        if (filesDir.resolve("ca-mounted").exists()) {
            Thread {
                runCatching { RootShell.exec(SystemCa.removeScript(filesDir.resolve("ca-mounted").readText().trim()), 20_000) }
                filesDir.resolve("ca-mounted").delete()
            }.apply { isDaemon = true }.start()
        }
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
    }

    fun upsert(row: Row) {
        rows.update { list ->
            val index = list.indexOfFirst { it.id == row.id }
            val next = if (index < 0) list + row else list.toMutableList().apply { this[index] = row }
            next.takeLast(2000)
        }
    }
}

sealed class Row {
    abstract val id: String
    abstract val at: Long

    data class Call(val call: CapturedCall) : Row() {
        override val id: String get() = call.id
        override val at: Long get() = call.startedAt
    }

    data class Connect(val connect: CapturedConnect) : Row() {
        override val id: String get() = connect.id
        override val at: Long get() = connect.startedAt
    }
}
