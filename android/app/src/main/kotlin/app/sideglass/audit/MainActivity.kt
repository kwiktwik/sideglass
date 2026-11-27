package app.sideglass.audit

import android.Manifest
import android.content.Intent
import android.media.projection.MediaProjectionManager
import android.net.VpnService
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import app.sideglass.audit.ui.AuditAppScreen
import app.sideglass.audit.ui.AuditTheme
import android.security.KeyChain

class MainActivity : ComponentActivity() {
    private val vm: AuditViewModel by viewModels()
    private var pendingDecrypt = false
    private var pendingSystem = false
    private var pendingRoot = false

    private val notifications = registerForActivityResult(ActivityResultContracts.RequestPermission()) {
        prepareVpn()
    }
    private val vpnConsent = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        if (result.resultCode == RESULT_OK) prepareScreen()
        else vm.live.error.value = "VPN permission is required to see API calls."
    }
    private val screenConsent = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        // Declining screen capture still runs a network-only audit; the session screen says the
        // screen is not being recorded (live.video stays false).
        startCapture(result.resultCode, result.data)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        setContent {
            AuditTheme {
                AuditAppScreen(
                    vm = vm,
                    onStart = ::begin,
                    onStop = {
                        startService(Intent(this, CaptureService::class.java).setAction(CaptureService.ACTION_STOP))
                    },
                    onInstallCert = ::installCert,
                    onUsage = { startActivity(Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS)) },
                    onShare = ::share,
                )
            }
        }
    }

    override fun onResume() {
        super.onResume()
        vm.refresh()
    }

    private fun begin(decrypt: Boolean, systemCa: Boolean, root: Boolean) {
        pendingDecrypt = decrypt
        pendingSystem = systemCa
        pendingRoot = root
        vm.live.error.value = null
        if (Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != android.content.pm.PackageManager.PERMISSION_GRANTED
        ) {
            notifications.launch(Manifest.permission.POST_NOTIFICATIONS)
            return
        }
        prepareVpn()
    }

    private fun prepareVpn() {
        val prepare = VpnService.prepare(this)
        if (prepare != null) vpnConsent.launch(prepare) else prepareScreen()
    }

    private fun prepareScreen() {
        val manager = getSystemService(MediaProjectionManager::class.java)
        screenConsent.launch(manager.createScreenCaptureIntent())
    }

    private fun startCapture(resultCode: Int, data: Intent?) {
        val id = System.currentTimeMillis().toString()
        val intent = Intent(this, CaptureService::class.java).setAction(CaptureService.ACTION_START)
            .putExtra(CaptureService.EXTRA_ID, id)
            .putExtra(CaptureService.EXTRA_DECRYPT, pendingDecrypt)
            .putExtra(CaptureService.EXTRA_SYSTEM_CA, pendingSystem && pendingRoot)
            .putExtra(CaptureService.EXTRA_ROOT, pendingRoot)
            .putExtra(CaptureService.EXTRA_RESULT_CODE, resultCode)
        if (data != null) intent.putExtra(CaptureService.EXTRA_DATA, data)
        ContextCompat.startForegroundService(this, intent)
        vm.page = Page.Session(id)
    }

    private fun installCert() {
        val certificate = vm.ca ?: return
        val intent = KeyChain.createInstallIntent()
        intent.putExtra(KeyChain.EXTRA_CERTIFICATE, certificate.certificate.encoded)
        intent.putExtra(KeyChain.EXTRA_NAME, "Sideglass Audit")
        startActivity(intent)
    }

    private fun share(id: String) {
        if (vm.exporting) return
        vm.exporting = true
        lifecycleScope.launch {
            // Zipping a long audit reads every body and the video: keep it off the main thread.
            val zip = runCatching { withContext(Dispatchers.IO) { vm.store.zip(id) } }
            vm.exporting = false
            zip.onFailure { vm.live.error.value = "Export failed. ${it.message}" }
            val file = zip.getOrNull() ?: return@launch
            val uri = FileProvider.getUriForFile(this@MainActivity, "$packageName.files", file)
            val send = Intent(Intent.ACTION_SEND)
                .setType("application/zip")
                .putExtra(Intent.EXTRA_STREAM, uri)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            startActivity(Intent.createChooser(send, "Export audit"))
        }
    }
}
