package app.sideglass.audit

import android.app.Application
import android.app.AppOpsManager
import android.content.Context
import android.os.Handler
import android.os.Looper
import android.os.Process
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.AndroidViewModel
import app.sideglass.audit.core.CertificateAuthority

class AuditViewModel(app: Application) : AndroidViewModel(app) {
    private val audit = app as AuditApp
    private val main = Handler(Looper.getMainLooper())
    private val prefs = app.getSharedPreferences("audit", Context.MODE_PRIVATE)
    val live = audit.live
    val store = audit.store

    var ca by mutableStateOf<CertificateAuthority?>(null)
        private set
    var sessions by mutableStateOf<List<Summary>>(emptyList())
        private set
    var allowed by mutableStateOf(prefs.getBoolean("allowed", false))
    var decrypt by mutableStateOf(prefs.getBoolean("decrypt", false))
    var systemCa by mutableStateOf(prefs.getBoolean("systemCa", false))
    var root by mutableStateOf<Boolean?>(null)
    var rootMessage by mutableStateOf<String?>(null)
    var page by mutableStateOf<Page>(Page.Home)
    var showAll by mutableStateOf(false)
    var exporting by mutableStateOf(false)

    init {
        Thread {
            val loaded = CaStore.load(app)
            main.post { ca = loaded }
        }.apply { isDaemon = true }.start()
        refresh()
    }

    fun allow(on: Boolean) {
        allowed = on
        prefs.edit().putBoolean("allowed", on).apply()
    }

    fun chooseDecrypt(on: Boolean) {
        decrypt = on
        prefs.edit().putBoolean("decrypt", on).apply()
    }

    fun chooseSystemCa(on: Boolean) {
        systemCa = on
        prefs.edit().putBoolean("systemCa", on).apply()
    }

    fun refresh() {
        sessions = store.list()
    }

    fun checkRoot() {
        rootMessage = "Asking for root…"
        Thread {
            val ok = SystemCa.rooted()
            main.post {
                root = ok
                if (ok) {
                    chooseSystemCa(true)
                    rootMessage = null
                } else {
                    chooseSystemCa(false)
                    rootMessage = "This phone did not grant root."
                }
            }
        }.apply { isDaemon = true }.start()
    }

    fun hasUsage(): Boolean {
        val ops = getApplication<Application>().getSystemService(AppOpsManager::class.java) ?: return false
        val mode = if (android.os.Build.VERSION.SDK_INT >= 29) {
            ops.unsafeCheckOpNoThrow(AppOpsManager.OPSTR_GET_USAGE_STATS, Process.myUid(), getApplication<Application>().packageName)
        } else {
            @Suppress("DEPRECATION")
            ops.checkOpNoThrow(AppOpsManager.OPSTR_GET_USAGE_STATS, Process.myUid(), getApplication<Application>().packageName)
        }
        return mode == AppOpsManager.MODE_ALLOWED
    }
}

sealed interface Page {
    data object Home : Page
    data class Session(val id: String) : Page
    data class Detail(val sessionId: String, val callId: String) : Page
}
