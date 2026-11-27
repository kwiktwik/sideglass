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
import androidx.lifecycle.viewModelScope
import app.sideglass.audit.core.CertificateAuthority
import app.sideglass.audit.core.Lab
import app.sideglass.audit.core.LabServer
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File

class AuditViewModel(app: Application) : AndroidViewModel(app) {
    private val audit = app as AuditApp
    private val main = Handler(Looper.getMainLooper())
    private val prefs = app.getSharedPreferences("audit", Context.MODE_PRIVATE)
    private val labPrefs = app.getSharedPreferences("lab", Context.MODE_PRIVATE)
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
    var lab by mutableStateOf(
        LabServer(
            url = labPrefs.getString("url", "").orEmpty(),
            token = labPrefs.getString("token", "").orEmpty(),
            accessId = labPrefs.getString("accessId", "").orEmpty(),
            accessSecret = labPrefs.getString("accessSecret", "").orEmpty(),
        ),
    )
        private set
    var upload by mutableStateOf<UploadState?>(null)
        private set

    /**
     * One zip at a time. Export shares audit.zip and Upload sends upload.zip, so an upload never
     * truncates the file the share sheet is still reading.
     */
    val zipping: Boolean get() = exporting || upload?.done == false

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

    /** Saves the lab settings, or returns what to fix. The URL is saved trimmed, without a trailing slash. */
    fun saveLab(server: LabServer): String? {
        val clean = LabServer(
            url = server.url.trim().trimEnd('/'),
            token = server.token.trim(),
            accessId = server.accessId.trim(),
            accessSecret = server.accessSecret.trim(),
        )
        if (clean.url.isNotEmpty() || clean.token.isNotEmpty()) Lab.problem(clean)?.let { return it }
        labPrefs.edit()
            .putString("url", clean.url)
            .putString("token", clean.token)
            .putString("accessId", clean.accessId)
            .putString("accessSecret", clean.accessSecret)
            .apply()
        lab = clean
        return null
    }

    /** The audit's zip. Reads every body and the video, so it runs on the IO pool. */
    suspend fun zip(id: String, name: String = "audit.zip"): File = withContext(Dispatchers.IO) { store.zip(id, name) }

    fun uploadToLab(id: String) {
        if (zipping) return
        val server = lab
        Lab.problem(server)?.let { problem ->
            upload = UploadState(id, done = true, error = if (server.url.isBlank()) "Add a lab server on the home screen first." else problem)
            return
        }
        upload = UploadState(id)
        viewModelScope.launch {
            val result = runCatching {
                val file = zip(id, "upload.zip")
                withContext(Dispatchers.IO) {
                    var shown = -1
                    Lab.upload(server, file, "audit-$id.zip") { sent, total ->
                        val percent = if (total > 0) (sent * 100 / total).toInt() else 0
                        if (percent != shown) {
                            shown = percent
                            main.post { if (upload?.done == false) upload = UploadState(id, percent = percent) }
                        }
                    }
                }
            }
            // A cancelled upload (the screen went away) records nothing: the lab may already have it.
            result.exceptionOrNull()?.let { if (it is CancellationException) throw it }
            // Runs after any progress posted from the IO thread, so the final state wins.
            main.post {
                upload = result.fold(
                    onSuccess = { UploadState(id, done = true, link = it.link) },
                    onFailure = { UploadState(id, done = true, error = "Upload failed. ${it.message ?: it.javaClass.simpleName}") },
                )
            }
        }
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

/** One "Upload to lab" run. [percent] is the share of the zip sent so far. */
data class UploadState(
    val sessionId: String,
    val percent: Int = 0,
    val done: Boolean = false,
    val link: String? = null,
    val error: String? = null,
)

sealed interface Page {
    data object Home : Page
    data class Session(val id: String) : Page
    data class Detail(val sessionId: String, val callId: String) : Page
}
