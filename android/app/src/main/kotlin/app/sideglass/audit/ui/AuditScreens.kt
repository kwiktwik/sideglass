package app.sideglass.audit.ui

import android.content.pm.PackageManager
import android.widget.MediaController
import android.widget.VideoView
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.Checkbox
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import app.sideglass.audit.AuditViewModel
import app.sideglass.audit.LiveState
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import java.io.File
import app.sideglass.audit.Page
import app.sideglass.audit.Row
import app.sideglass.audit.core.Bodies
import app.sideglass.audit.core.CapturedCall
import app.sideglass.audit.core.Json
import app.sideglass.audit.core.LabServer
import java.text.DateFormat
import java.util.Date

@Composable
fun AuditAppScreen(
    vm: AuditViewModel,
    onStart: (decrypt: Boolean, systemCa: Boolean, root: Boolean) -> Unit,
    onStop: () -> Unit,
    onInstallCert: () -> Unit,
    onUsage: () -> Unit,
    onShare: (String) -> Unit,
) {
    when (val page = vm.page) {
        Page.Home -> HomeScreen(vm, onStart, onInstallCert, onUsage)
        is Page.Session -> SessionScreen(vm, page.id, onStop, onShare) { callId ->
            vm.page = Page.Detail(page.id, callId)
        }
        is Page.Detail -> DetailScreen(vm, page.sessionId, page.callId) { vm.page = Page.Session(page.sessionId) }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun HomeScreen(
    vm: AuditViewModel,
    onStart: (Boolean, Boolean, Boolean) -> Unit,
    onInstallCert: () -> Unit,
    onUsage: () -> Unit,
) {
    var confirm by remember { mutableStateOf(false) }
    val running by vm.live.running.collectAsState()
    val starting by vm.live.starting.collectAsState()
    val stopping by vm.live.stopping.collectAsState()
    val error by vm.live.error.collectAsState()
    Scaffold(topBar = { TopAppBar(title = { Text("Sideglass") }) }) { padding ->
        LazyColumn(
            Modifier.fillMaxSize().padding(padding).padding(horizontal = 16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            item {
                Text(
                    "Records the screen and the API calls of apps you are allowed to test. The recording and the calls stay on this phone.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurface.copy(alpha = 0.75f),
                )
            }
            item {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Checkbox(checked = vm.allowed, onCheckedChange = vm::allow)
                    Text("I will only use this on apps I am allowed to test.")
                }
            }
            if (running || starting || stopping) {
                item {
                    Card(Modifier.fillMaxWidth()) {
                        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            Text(
                                when {
                                    stopping -> "Stopping audit…"
                                    running -> "Audit in progress"
                                    else -> "Starting audit…"
                                },
                                style = MaterialTheme.typography.titleMedium,
                            )
                            Button(onClick = { vm.live.sessionId.value?.let { vm.page = Page.Session(it) } }) { Text("Open") }
                        }
                    }
                }
            }
            error?.let { message ->
                item { Text(message, color = MaterialTheme.colorScheme.error) }
            }
            item {
                Card(Modifier.fillMaxWidth()) {
                    Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        val certificate = vm.ca
                        Text(if (certificate == null) "Preparing certificate…" else "Certificate ready")
                        if (certificate != null) {
                            Text(certificate.fingerprint(), style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace)
                            TextButton(onClick = onInstallCert) { Text("Install user certificate") }
                        }
                        TextButton(onClick = onUsage) {
                            Text(if (vm.hasUsage()) "Usage access is on" else "Grant usage access")
                        }
                        LabeledSwitch(
                            "Decrypt HTTPS",
                            "Shows paths, headers and bodies when the app trusts the certificate. Other HTTPS calls fail until you stop.",
                            vm.decrypt,
                        ) { on -> if (on) confirm = true else vm.chooseDecrypt(false) }
                        LabeledSwitch(
                            "System certificate (root)",
                            "Installs the certificate for every app while the audit is running, then removes it.",
                            vm.systemCa,
                        ) { on ->
                            if (!on) vm.chooseSystemCa(false) else vm.checkRoot()
                        }
                        vm.rootMessage?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
                        Text(
                            "Root: " + when (vm.root) {
                                true -> "available"
                                false -> "not available"
                                null -> "not checked"
                            },
                            style = MaterialTheme.typography.bodySmall,
                        )
                    }
                }
            }
            item { LabCard(vm) }
            item {
                Button(
                    onClick = { onStart(vm.decrypt, vm.systemCa, vm.root == true || vm.systemCa) },
                    enabled = vm.allowed && vm.ca != null && !running && !starting && !stopping,
                    modifier = Modifier.fillMaxWidth().height(52.dp),
                ) { Text("Start audit") }
            }
            item { Text("Past audits", style = MaterialTheme.typography.titleMedium) }
            if (vm.sessions.isEmpty()) {
                item { Text("None yet.", color = MaterialTheme.colorScheme.onSurface.copy(alpha = 0.6f)) }
            }
            items(vm.sessions, key = { it.id }) { session ->
                Card(onClick = { vm.page = Page.Session(session.id) }, modifier = Modifier.fillMaxWidth()) {
                    Column(Modifier.padding(14.dp)) {
                        Text(DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT).format(Date(session.startedAt)))
                        val length = if (session.endedAt > session.startedAt) clock(session.endedAt - session.startedAt) else "in progress"
                        Text(
                            "${session.calls} calls · $length" + if (session.video) " · video" else "",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurface.copy(alpha = 0.7f),
                        )
                    }
                }
            }
            item { Spacer(Modifier.height(24.dp)) }
        }
    }
    if (confirm) {
        AlertDialog(
            onDismissRequest = { confirm = false },
            title = { Text("Decrypt HTTPS") },
            text = {
                Text(
                    "Calls are decrypted only when the app trusts the Sideglass certificate. Apps that reject it cannot reach their servers until you stop. HTTP/3 is blocked so apps retry over TLS. gRPC and pinned apps stay unreadable.",
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    vm.chooseDecrypt(true)
                    confirm = false
                }) { Text("Turn on") }
            },
            dismissButton = { TextButton(onClick = { confirm = false }) { Text("Cancel") } },
        )
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun SessionScreen(
    vm: AuditViewModel,
    id: String,
    onStop: () -> Unit,
    onShare: (String) -> Unit,
    onCall: (String) -> Unit,
) {
    val liveId by vm.live.sessionId.collectAsState()
    val liveRows by vm.live.rows.collectAsState()
    val running by vm.live.running.collectAsState()
    val starting by vm.live.starting.collectAsState()
    val stopping by vm.live.stopping.collectAsState()
    val foreground by vm.live.foreground.collectAsState()
    val liveStartedAt by vm.live.startedAt.collectAsState()
    val error by vm.live.error.collectAsState()
    val decrypt by vm.live.decrypt.collectAsState()
    val recordingScreen by vm.live.video.collectAsState()
    // The live list only while this audit is in progress. A finished audit is read from disk in full.
    val live = liveId == id && (running || starting || stopping)
    val saved by produceState<Saved?>(null, id, live) {
        value = if (live) null else withContext(Dispatchers.IO) {
            Saved(vm.store.loadRows(id), vm.store.meta(id)?.startedAt ?: 0L, vm.store.video(id))
        }
    }
    val rows = if (live) liveRows else saved?.rows.orEmpty()
    val startedAt = if (live) liveStartedAt else saved?.startedAt ?: 0L
    val video = if (live) null else saved?.video
    var query by remember { mutableStateOf("") }
    var player by remember { mutableStateOf<VideoView?>(null) }
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(running) {
        while (running) {
            now = System.currentTimeMillis()
            delay(1000)
        }
    }
    val context = LocalContext.current
    val shown = rows.filter { row ->
        val text = when (row) {
            is Row.Call -> "${row.call.method} ${row.call.url} ${row.call.app.orEmpty()} ${row.call.status ?: ""}"
            is Row.Connect -> "${row.connect.protocol} ${row.connect.host} ${row.connect.port}"
        }
        val kindOk = vm.showAll || row is Row.Call || (row is Row.Connect && (row.connect.tls || row.connect.quic))
        kindOk && (query.isBlank() || text.contains(query, ignoreCase = true))
    }
    // Seek once, when a call is picked. Recompositions (filter typing, switches) never seek.
    val seekTo: ((Long) -> Unit)? = if (video != null && startedAt > 0) {
        { at -> player?.seekTo((at - startedAt).coerceIn(0, Int.MAX_VALUE.toLong()).toInt()) }
    } else null
    Scaffold(
        topBar = {
            TopAppBar(
                title = {
                    Text(
                        when {
                            !live -> "Audit"
                            stopping -> "Stopping…"
                            recordingScreen -> "Recording"
                            else -> "Capturing network"
                        },
                    )
                },
                navigationIcon = { TextButton(onClick = { vm.page = Page.Home; vm.refresh() }) { Text("Back") } },
                actions = {
                    when {
                        live && stopping -> TextButton(onClick = {}, enabled = false) { Text("Stopping") }
                        live -> TextButton(onClick = onStop, enabled = running) { Text("Stop") }
                        else -> {
                            TextButton(onClick = { onShare(id) }, enabled = !vm.zipping) {
                                Text(if (vm.exporting) "Exporting…" else "Export")
                            }
                            TextButton(onClick = { vm.uploadToLab(id) }, enabled = !vm.zipping) {
                                Text(if (vm.upload?.done == false) "Uploading…" else "Upload to lab")
                            }
                        }
                    }
                },
            )
        },
    ) { padding ->
        Column(Modifier.fillMaxSize().padding(padding)) {
            if (live) {
                Text(
                    (if (starting && !running) "Starting" else "● ${clock(now - startedAt)}") +
                        (foreground?.let { "  ·  ${label(context.packageManager, it)}" } ?: ""),
                    Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
                    color = MaterialTheme.colorScheme.error,
                )
                if (!recordingScreen && !starting) {
                    Text(
                        "The screen is not being recorded. Only network calls are captured.",
                        Modifier.padding(horizontal = 16.dp, vertical = 4.dp),
                        style = MaterialTheme.typography.bodySmall,
                    )
                }
            }
            error?.let { Text(it, Modifier.padding(horizontal = 16.dp), color = MaterialTheme.colorScheme.error) }
            vm.upload?.takeIf { it.sessionId == id && !live }?.let { upload ->
                val pad = Modifier.padding(horizontal = 16.dp, vertical = 4.dp)
                when {
                    upload.error != null -> Text(upload.error, pad, color = MaterialTheme.colorScheme.error)
                    upload.link != null -> SelectionContainer { Text("Uploaded to the lab: ${upload.link}", pad) }
                    else -> Text(if (upload.percent < 100) "Uploading to the lab… ${upload.percent}%" else "Waiting for the lab…", pad)
                }
            }
            if (decrypt && running) {
                Text(
                    "Decrypt is on. Apps that reject the certificate cannot reach their servers until you stop.",
                    Modifier.padding(horizontal = 16.dp, vertical = 4.dp),
                    style = MaterialTheme.typography.bodySmall,
                )
            }
            if (live && liveRows.size >= LiveState.LIVE_LIMIT) {
                Text(
                    "Showing the latest ${LiveState.LIVE_LIMIT} rows. The full audit opens after you stop.",
                    Modifier.padding(horizontal = 16.dp, vertical = 4.dp),
                    style = MaterialTheme.typography.bodySmall,
                )
            }
            if (video != null) {
                AndroidView(
                    factory = { ctx ->
                        VideoView(ctx).apply {
                            setVideoPath(video.absolutePath)
                            val controls = MediaController(ctx)
                            setMediaController(controls)
                            controls.setAnchorView(this)
                            setOnPreparedListener { mp -> if (mp.currentPosition == 0) mp.seekTo(1) }
                            player = this
                        }
                    },
                    onRelease = { view ->
                        view.stopPlayback()
                        if (player === view) player = null
                    },
                    modifier = Modifier.fillMaxWidth().height(220.dp),
                )
            }
            Row(Modifier.padding(horizontal = 16.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                OutlinedTextField(query, { query = it }, Modifier.weight(1f), singleLine = true, placeholder = { Text("Filter") })
            }
            Row(Modifier.padding(horizontal = 16.dp), verticalAlignment = Alignment.CenterVertically) {
                Text("All connections", Modifier.weight(1f))
                Switch(checked = vm.showAll, onCheckedChange = { vm.showAll = it })
            }
            if (shown.isEmpty()) {
                Text(
                    when {
                        live -> "Use an app. Its calls will show up here."
                        saved == null -> "Loading…"
                        else -> "No calls in this audit."
                    },
                    Modifier.padding(16.dp),
                    color = MaterialTheme.colorScheme.onSurface.copy(alpha = 0.65f),
                )
            }
            LazyColumn(Modifier.weight(1f).fillMaxWidth()) {
                items(shown, key = { it.key }) { row ->
                    when (row) {
                        is Row.Call -> CallRow(
                            row.call,
                            startedAt,
                            onSeek = seekTo?.let { seek -> { seek(row.call.startedAt) } },
                        ) { onCall(row.call.id) }
                        is Row.Connect -> ConnectRow(row, startedAt, onSeek = seekTo?.let { seek -> { seek(row.connect.startedAt) } })
                    }
                    HorizontalDivider()
                }
            }
        }
    }
}

private class Saved(val rows: List<Row>, val startedAt: Long, val video: File?)

@Composable
private fun CallRow(call: CapturedCall, startedAt: Long, onSeek: (() -> Unit)?, onClick: () -> Unit) {
    val host = call.url.substringAfter("://").substringBefore("/")
    val path = "/" + call.url.substringAfter("://").substringAfter("/", "")
    // With a video, tapping the row jumps the video to the call. "Details" opens the call.
    val tap = if (onSeek != null) Modifier.clickable(onClick = onSeek) else Modifier
    Column(Modifier.fillMaxWidth().then(tap).padding(horizontal = 16.dp, vertical = 10.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(call.method, color = MaterialTheme.colorScheme.primary, modifier = Modifier.padding(end = 8.dp))
            Text(host, Modifier.weight(1f), maxLines = 1)
            Text(
                call.status?.toString() ?: "—",
                color = when (call.status) {
                    in 200..299 -> MaterialTheme.colorScheme.primary
                    null -> MaterialTheme.colorScheme.error
                    else -> MaterialTheme.colorScheme.error
                },
            )
        }
        Text(path, maxLines = 2, style = MaterialTheme.typography.bodyMedium)
        val meta = listOfNotNull(
            if (startedAt > 0) clock(call.startedAt - startedAt) else null,
            call.app,
            if (call.durationMs > 0) "${call.durationMs} ms" else null,
            call.error,
        ).joinToString("  ·  ")
        if (meta.isNotEmpty()) {
            Text(meta, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurface.copy(alpha = 0.65f))
        }
        TextButton(onClick = onClick) { Text("Details") }
    }
}

@Composable
private fun ConnectRow(row: Row.Connect, startedAt: Long, onSeek: (() -> Unit)?) {
    val connect = row.connect
    val tap = if (onSeek != null) Modifier.clickable(onClick = onSeek) else Modifier
    Column(Modifier.fillMaxWidth().then(tap).padding(horizontal = 16.dp, vertical = 10.dp)) {
        Text("${connect.host}:${connect.port}", style = MaterialTheme.typography.bodyLarge)
        Text(
            listOfNotNull(
                if (connect.quic) "HTTP/3" else if (connect.tls) "TLS" else connect.protocol.uppercase(),
                if (startedAt > 0) clock(connect.startedAt - startedAt) else null,
                connect.app,
                "host only",
                connect.error,
            ).joinToString("  ·  "),
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurface.copy(alpha = 0.65f),
        )
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun DetailScreen(vm: AuditViewModel, sessionId: String, callId: String, onBack: () -> Unit) {
    val liveRows by vm.live.rows.collectAsState()
    val saved by produceState<CapturedCall?>(null, sessionId, callId) {
        value = withContext(Dispatchers.IO) {
            vm.store.loadRows(sessionId).filterIsInstance<Row.Call>().lastOrNull { it.call.id == callId }?.call
        }
    }
    val call = liveRows.filterIsInstance<Row.Call>().firstOrNull { it.call.id == callId }?.call ?: saved
    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text(call?.method ?: "Call") },
                navigationIcon = { TextButton(onClick = onBack) { Text("Back") } },
            )
        },
    ) { padding ->
        if (call == null) {
            Text("This call is no longer in the audit.", Modifier.padding(padding).padding(16.dp))
            return@Scaffold
        }
        SelectionContainer {
            LazyColumn(Modifier.fillMaxSize().padding(padding).padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                item { Text(call.url, style = MaterialTheme.typography.titleMedium) }
                item {
                    Text(
                        listOfNotNull(call.status?.let { "$it ${call.statusText}" }, call.app, "${call.durationMs} ms", call.error).joinToString("\n"),
                    )
                }
                item { Section("Request headers", headers(call.requestHeaders)) }
                item { Section("Request body", body(call.requestBody, call.requestTruncated, call.requestHeaders, call.requestEncoding)) }
                item { Section("Response headers", headers(call.responseHeaders)) }
                item { Section("Response body", body(call.responseBody, call.responseTruncated, call.responseHeaders, call.responseEncoding)) }
            }
        }
    }
}

@Composable
private fun LabCard(vm: AuditViewModel) {
    var editing by remember { mutableStateOf(false) }
    Card(Modifier.fillMaxWidth()) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Text("Lab server")
            if (!editing) {
                Text(
                    vm.lab.url.ifBlank { "Not set. Upload to lab sends an audit's zip to your own Sideglass lab." },
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurface.copy(alpha = 0.65f),
                )
                TextButton(onClick = { editing = true }) { Text(if (vm.lab.url.isBlank()) "Set up" else "Edit") }
                return@Column
            }
            var url by remember { mutableStateOf(vm.lab.url) }
            var token by remember { mutableStateOf(vm.lab.token) }
            var accessId by remember { mutableStateOf(vm.lab.accessId) }
            var accessSecret by remember { mutableStateOf(vm.lab.accessSecret) }
            var problem by remember { mutableStateOf<String?>(null) }
            OutlinedTextField(url, { url = it }, Modifier.fillMaxWidth(), singleLine = true, label = { Text("URL") }, placeholder = { Text("https://lab.example.com") })
            OutlinedTextField(token, { token = it }, Modifier.fillMaxWidth(), singleLine = true, label = { Text("Token") }, visualTransformation = PasswordVisualTransformation())
            Text(
                "If the lab is behind Cloudflare Access, add a service token. Leave both empty otherwise.",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurface.copy(alpha = 0.65f),
            )
            OutlinedTextField(accessId, { accessId = it }, Modifier.fillMaxWidth(), singleLine = true, label = { Text("Access client ID") })
            OutlinedTextField(accessSecret, { accessSecret = it }, Modifier.fillMaxWidth(), singleLine = true, label = { Text("Access client secret") }, visualTransformation = PasswordVisualTransformation())
            problem?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
            Row {
                Button(onClick = {
                    problem = vm.saveLab(LabServer(url, token, accessId, accessSecret))
                    if (problem == null) editing = false
                }) { Text("Save") }
                TextButton(onClick = { editing = false }) { Text("Cancel") }
            }
        }
    }
}

@Composable
private fun Section(title: String, body: String) {
    Text(title, style = MaterialTheme.typography.titleSmall, color = MaterialTheme.colorScheme.primary)
    Text(body.ifBlank { "—" }, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall)
}

@Composable
private fun LabeledSwitch(title: String, subtitle: String, checked: Boolean, onChange: (Boolean) -> Unit) {
    Row(verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) {
            Text(title)
            Text(subtitle, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurface.copy(alpha = 0.65f))
        }
        Switch(checked = checked, onCheckedChange = onChange)
    }
}

private fun headers(list: List<Pair<String, String>>): String =
    list.joinToString("\n") { (name, value) -> "$name: $value" }

private fun body(bytes: ByteArray, truncated: Boolean, headerList: List<Pair<String, String>>, decodedFrom: String?): String {
    val note = decodedFrom?.let { "Decoded from Content-Encoding: $it.\n\n" }.orEmpty()
    val encoding = headerList.firstOrNull { it.first.equals("content-encoding", true) }?.second
    if (bytes.isNotEmpty() && encoding != null && !encoding.equals("identity", true)) {
        // Still encoded on the wire (brotli, or a truncated capture): say so instead of "Binary".
        return "Encoded with $encoding, ${bytes.size} bytes. Not decoded" + if (truncated) " because the capture is truncated." else "."
    }
    val shown = Bodies.present(bytes, truncated)
    val trimmed = shown.trim()
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
        val pretty = runCatching { Json.parse(trimmed).render(pretty = true) }.getOrNull()
        if (pretty != null) return note + if (truncated) "$pretty\n\nTruncated." else pretty
    }
    return note + shown
}

private fun clock(ms: Long): String {
    val seconds = (ms / 1000).coerceAtLeast(0)
    return "%d:%02d".format(seconds / 60, seconds % 60)
}

private fun label(pm: PackageManager, pkg: String): String = try {
    pm.getApplicationLabel(pm.getApplicationInfo(pkg, 0)).toString()
} catch (_: Exception) {
    pkg
}
