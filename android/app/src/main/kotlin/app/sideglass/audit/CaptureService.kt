package app.sideglass.audit

import android.app.Notification
import android.app.PendingIntent
import android.app.usage.UsageEvents
import android.app.usage.UsageStatsManager
import android.content.Intent
import android.content.pm.ServiceInfo
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.MediaRecorder
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.net.VpnService
import android.os.Build
import android.os.ParcelFileDescriptor
import androidx.core.app.NotificationCompat
import app.sideglass.audit.core.Attributor
import app.sideglass.audit.core.CertificateAuthority
import app.sideglass.audit.core.MitmProxy
import app.sideglass.audit.core.NatRelay
import app.sideglass.audit.core.ProcNet
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.net.InetSocketAddress
import java.net.Socket

class CaptureService : VpnService() {
    private val audit by lazy { application as AuditApp }

    /**
     * Everything one audit owns. A stop tears down only its own session, so a slow teardown
     * (unmounting the system CA can take seconds) never touches the audit started after it.
     */
    private class Session(val id: String) {
        val lock = Any()
        @Volatile var stopping = false
        var starter: Thread? = null
        var tun: ParcelFileDescriptor? = null
        var tunOutput: FileOutputStream? = null
        var relay: NatRelay? = null
        var proxy: MitmProxy? = null
        var watcher: Thread? = null
        var mountedName: String? = null
        var projection: MediaProjection? = null
        var projectionCallback: MediaProjection.Callback? = null
        var display: VirtualDisplay? = null
        var recorder: MediaRecorder? = null
        var videoFile: File? = null
        @Volatile var recording = false
    }

    /** The audit that is running or being stopped. Only read and written on the main thread. */
    private var current: Session? = null
    private var lastStartId = 0
    @Volatile private var foregroundPkg: String? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        lastStartId = startId
        when (intent?.action) {
            ACTION_START -> bringUp(intent)
            ACTION_STOP -> current?.let { windDown(it) } ?: stopSelf(startId)
            // A restart with no intent, or anything else: there is no audit to resume.
            else -> if (current == null) stopSelf(startId)
        }
        // A killed audit is not restarted: the screen projection and VPN consent do not survive.
        return START_NOT_STICKY
    }

    override fun onRevoke() {
        current?.let { windDown(it) }
    }

    override fun onDestroy() {
        current?.let { windDown(it) }
        super.onDestroy()
    }

    private fun bringUp(intent: Intent) {
        val resultCode = intent.getIntExtra(EXTRA_RESULT_CODE, 0)
        val resultData = if (Build.VERSION.SDK_INT >= 33) {
            intent.getParcelableExtra(EXTRA_DATA, Intent::class.java)
        } else {
            @Suppress("DEPRECATION")
            intent.getParcelableExtra(EXTRA_DATA)
        }
        val record = resultCode == RESULT_OK && resultData != null
        // Started with startForegroundService: always go foreground, even when refusing the start.
        startInForeground(record && current == null)
        val id = intent.getStringExtra(EXTRA_ID)
        if (current != null || id == null) {
            if (current != null) audit.live.error.value = "The last audit is still stopping. Try again in a moment."
            if (current == null) stopSelf(lastStartId)
            return
        }
        val decrypt = intent.getBooleanExtra(EXTRA_DECRYPT, false)
        val systemCa = intent.getBooleanExtra(EXTRA_SYSTEM_CA, false)
        val useRoot = intent.getBooleanExtra(EXTRA_ROOT, false)
        val session = Session(id)
        current = session
        foregroundPkg = null
        audit.live.reset(id, decrypt)
        audit.store.create(id, decrypt, audit.live.startedAt.value)
        if (record) {
            try {
                startRecording(session, resultCode, resultData!!)
            } catch (e: Exception) {
                audit.live.error.value = "Screen recording did not start. ${e.message}"
                audit.live.video.value = false
                releaseRecording(session)
            }
        }
        session.starter = Thread({
            try {
                if (session.stopping) return@Thread
                val ca = CaStore.load(this)
                if (systemCa) mountCa(session, ca)
                if (session.stopping) return@Thread
                val mitm = MitmProxy(ca, onCall = { call ->
                    audit.store.append(id, call.toJson())
                    audit.live.upsert(Row.Call(call))
                })
                mitm.protect = { socket -> protect(socket) }
                mitm.attributor = attributor(useRoot)
                val proxyPort = mitm.start()
                session.proxy = mitm
                val nat = NatRelay(
                    proxyPort = proxyPort,
                    tlsPorts = if (decrypt) setOf(443) else emptySet(),
                    blockQuic = decrypt,
                    send = { packet ->
                        try {
                            session.tunOutput?.write(packet)
                        } catch (_: Exception) {
                        }
                    },
                )
                nat.prepareDatagram = { socket -> protect(socket) }
                nat.connector = { host, port ->
                    Socket().apply {
                        tcpNoDelay = true
                        protect(this)
                        connect(InetSocketAddress(host, port), 8_000)
                    }
                }
                nat.attributor = attributor(useRoot)
                nat.onConnect = { connect ->
                    audit.store.append(id, connect.toJson())
                    audit.live.upsert(Row.Connect(connect))
                }
                session.relay = nat
                if (session.stopping) return@Thread
                val pfd = openTun()
                if (pfd == null) {
                    audit.live.error.value = "The VPN was not allowed, so traffic is not being captured."
                    windDownLater(session)
                    return@Thread
                }
                session.tun = pfd
                if (session.stopping) return@Thread
                val input = FileInputStream(pfd.fileDescriptor)
                session.tunOutput = FileOutputStream(pfd.fileDescriptor)
                audit.live.starting.value = false
                audit.live.running.value = true
                watchForeground(session)
                Thread({
                    val buf = ByteArray(32767)
                    try {
                        while (!session.stopping) {
                            val n = input.read(buf)
                            if (n < 0) break
                            nat.onPacket(buf.copyOf(n))
                        }
                    } catch (_: Exception) {
                    }
                }, "sg-tun").apply { start() }
            } catch (e: Exception) {
                audit.live.error.value = e.message ?: "The audit could not start."
                windDownLater(session)
            }
        }, "sg-start").apply { start() }
    }

    private fun mountCa(session: Session, ca: CertificateAuthority) {
        val out = try {
            SystemCa.mount(ca)
        } catch (e: Exception) {
            audit.live.error.value = "System certificate was not installed. ${e.message}"
            return
        }
        // Remember the name even on a partial failure, so stop still tries to undo it.
        session.mountedName = ca.androidFileName
        File(filesDir, "ca-mounted").writeText(ca.androidFileName)
        if (!out.contains("SIDEGLASS_CA_OK")) {
            audit.live.error.value = "System certificate was not installed. ${out.take(300)}"
        }
    }

    private fun openTun(): ParcelFileDescriptor? {
        val builder = Builder()
            .setSession("Sideglass Audit")
            .addAddress("10.7.0.2", 32)
            .addRoute("0.0.0.0", 0)
            .addDnsServer("1.1.1.1")
            .addDnsServer("8.8.8.8")
            .setMtu(1280)
            .setBlocking(true)
        if (Build.VERSION.SDK_INT >= 29) builder.setMetered(false)
        runCatching { builder.addDisallowedApplication(packageName) }
        return try {
            builder.addAddress("fd00:70::2", 128)
            builder.addRoute("::", 0)
            builder.establish()
        } catch (_: Exception) {
            establishV4Only()
        }
    }

    private fun establishV4Only(): ParcelFileDescriptor? {
        val builder = Builder()
            .setSession("Sideglass Audit")
            .addAddress("10.7.0.2", 32)
            .addRoute("0.0.0.0", 0)
            .addDnsServer("1.1.1.1")
            .addDnsServer("8.8.8.8")
            .setMtu(1280)
            .setBlocking(true)
        if (Build.VERSION.SDK_INT >= 29) builder.setMetered(false)
        runCatching { builder.addDisallowedApplication(packageName) }
        return builder.establish()
    }

    private fun attributor(useRoot: Boolean): Attributor = Attributor { srcIp, srcPort, dstIp, dstPort ->
        val uid = if (useRoot) procUid(srcIp, srcPort, dstIp, dstPort) else null
        val fromSocket = uid?.let { packageManager.getPackagesForUid(it)?.firstOrNull { pkg -> pkg != packageName } }
        fromSocket ?: foregroundPkg?.takeUnless { it == packageName }
    }

    private var procAt = 0L
    private var procText = ""

    private fun procUid(srcIp: String, srcPort: Int, dstIp: String, dstPort: Int): Int? {
        val now = System.currentTimeMillis()
        if (now - procAt > 500) {
            procText = try {
                RootShell.exec("cat /proc/net/tcp; echo; cat /proc/net/tcp6", 4_000)
            } catch (_: Exception) {
                ""
            }
            procAt = now
        }
        if (procText.isBlank()) return null
        return ProcNet.findUid(procText, srcIp, srcPort, dstIp, dstPort)
    }

    private fun watchForeground(session: Session) {
        session.watcher = Thread({
            val stats = getSystemService(UsageStatsManager::class.java)
            while (!session.stopping) {
                val pkg = foregroundPackage(stats)
                if (pkg != null) {
                    foregroundPkg = pkg
                    audit.live.foreground.value = pkg
                }
                try {
                    Thread.sleep(500)
                } catch (_: InterruptedException) {
                    break
                }
            }
        }, "sg-fg").apply { isDaemon = true; start() }
    }

    private fun foregroundPackage(stats: UsageStatsManager?): String? {
        if (stats == null) return null
        val end = System.currentTimeMillis()
        val events = try {
            stats.queryEvents(end - 20_000, end)
        } catch (_: Exception) {
            return null
        }
        var pkg: String? = null
        val event = UsageEvents.Event()
        while (events.hasNextEvent()) {
            events.getNextEvent(event)
            // 1 is ACTIVITY_RESUMED (and the older MOVE_TO_FOREGROUND).
            if (event.eventType == 1) {
                pkg = event.packageName
            }
        }
        return pkg
    }

    private fun startRecording(session: Session, resultCode: Int, data: Intent) {
        val manager = getSystemService(MediaProjectionManager::class.java)
        val projection = manager.getMediaProjection(resultCode, data)
        session.projection = projection
        val callback = object : MediaProjection.Callback() {
            override fun onStop() {
                if (!session.stopping) windDownLater(session)
            }
        }
        session.projectionCallback = callback
        projection.registerCallback(callback, android.os.Handler(mainLooper))
        val (width, height, dpi) = captureSize()
        val file = File(audit.store.dir(session.id), "screen.mp4")
        session.videoFile = file
        val recorder = if (Build.VERSION.SDK_INT >= 31) MediaRecorder(this) else @Suppress("DEPRECATION") MediaRecorder()
        session.recorder = recorder
        recorder.setVideoSource(MediaRecorder.VideoSource.SURFACE)
        recorder.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
        recorder.setVideoEncoder(MediaRecorder.VideoEncoder.H264)
        recorder.setVideoSize(width, height)
        recorder.setVideoFrameRate(30)
        recorder.setVideoEncodingBitRate(4_000_000)
        recorder.setOutputFile(file.absolutePath)
        recorder.prepare()
        session.display = projection.createVirtualDisplay(
            "sideglass-audit",
            width,
            height,
            dpi,
            DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
            recorder.surface,
            null,
            null,
        )
        recorder.start()
        session.recording = true
        audit.live.video.value = true
    }

    private fun captureSize(): Triple<Int, Int, Int> {
        val metrics = resources.displayMetrics
        var width = metrics.widthPixels
        var height = metrics.heightPixels
        val longSide = maxOf(width, height)
        if (longSide > 1280) {
            val scale = 1280f / longSide
            width = (width * scale).toInt()
            height = (height * scale).toInt()
        }
        if (width % 2 != 0) width -= 1
        if (height % 2 != 0) height -= 1
        return Triple(width.coerceAtLeast(2), height.coerceAtLeast(2), metrics.densityDpi)
    }

    private fun startInForeground(record: Boolean) {
        val notification = notification()
        if (Build.VERSION.SDK_INT >= 34) {
            var types = ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
            if (record) types = types or ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
            startForeground(NOTIFICATION, notification, types)
        } else if (record && Build.VERSION.SDK_INT >= 29) {
            startForeground(NOTIFICATION, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION)
        } else {
            startForeground(NOTIFICATION, notification)
        }
    }

    private fun notification(): Notification {
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        val open = PendingIntent.getActivity(this, 1, Intent(this, MainActivity::class.java), flags)
        val stop = PendingIntent.getService(this, 2, Intent(this, CaptureService::class.java).setAction(ACTION_STOP), flags)
        return NotificationCompat.Builder(this, AuditApp.CHANNEL)
            .setSmallIcon(android.R.drawable.presence_video_online)
            .setContentTitle("Audit in progress")
            .setContentText("Screen and network are being recorded on this phone")
            .setOngoing(true)
            .setContentIntent(open)
            .addAction(android.R.drawable.ic_menu_close_clear_cancel, "Stop", stop)
            .build()
    }

    /** [windDown] from a background thread. */
    private fun windDownLater(session: Session) {
        android.os.Handler(mainLooper).post { windDown(session) }
    }

    /**
     * Stops [session]. Runs on the main thread. The live state keeps saying "running" until the
     * teardown is done, so Start stays disabled; the service stops itself only if no other start
     * arrived meanwhile.
     */
    private fun windDown(session: Session) {
        if (session.stopping) return
        session.stopping = true
        audit.live.stopping.value = true
        Thread({
            // Let the start thread finish, so every resource it opened is on the session.
            runCatching { session.starter?.join(90_000) }
            session.watcher?.interrupt()
            try {
                session.tun?.close()
            } catch (_: Exception) {
            }
            try {
                session.tunOutput?.close()
            } catch (_: Exception) {
            }
            session.relay?.close()
            session.proxy?.close()
            releaseRecording(session)
            val video = session.videoFile?.let { it.exists() && it.length() > 0 } == true
            runCatching { audit.store.finish(session.id, System.currentTimeMillis(), video) }
            val mounted = session.mountedName
            if (mounted != null) {
                val removed = runCatching { SystemCa.removed(SystemCa.unmount(mounted)) }.getOrDefault(false)
                // The marker stays when removal failed, so the next app start retries it.
                if (removed) File(filesDir, "ca-mounted").delete()
                else audit.live.error.value = SystemCa.STILL_MOUNTED
            }
            android.os.Handler(mainLooper).post {
                audit.live.video.value = video
                audit.live.starting.value = false
                audit.live.running.value = false
                audit.live.stopping.value = false
                if (current === session) {
                    current = null
                    stopForeground(STOP_FOREGROUND_REMOVE)
                    // Only the latest start id: a start delivered after this one keeps the service.
                    stopSelf(lastStartId)
                }
            }
        }, "sg-stop").start()
    }

    private fun releaseRecording(session: Session) {
        val rec: MediaRecorder?
        val screen: VirtualDisplay?
        val cast: MediaProjection?
        val callback: MediaProjection.Callback?
        synchronized(session.lock) {
            rec = session.recorder
            screen = session.display
            cast = session.projection
            callback = session.projectionCallback
            session.recorder = null
            session.display = null
            session.projection = null
            session.projectionCallback = null
        }
        if (rec != null) {
            if (session.recording) {
                try {
                    rec.stop()
                } catch (_: RuntimeException) {
                    session.videoFile?.delete()
                }
            }
            session.recording = false
            try {
                rec.release()
            } catch (_: Exception) {
            }
        }
        try {
            screen?.release()
        } catch (_: Exception) {
        }
        if (callback != null && cast != null) {
            try {
                cast.unregisterCallback(callback)
            } catch (_: Exception) {
            }
        }
        try {
            cast?.stop()
        } catch (_: Exception) {
        }
    }

    companion object {
        const val ACTION_START = "app.sideglass.audit.START"
        const val ACTION_STOP = "app.sideglass.audit.STOP"
        const val EXTRA_ID = "id"
        const val EXTRA_DECRYPT = "decrypt"
        const val EXTRA_SYSTEM_CA = "systemCa"
        const val EXTRA_ROOT = "root"
        const val EXTRA_RESULT_CODE = "resultCode"
        const val EXTRA_DATA = "resultData"
        private const val NOTIFICATION = 7
        private const val RESULT_OK = android.app.Activity.RESULT_OK
    }
}

