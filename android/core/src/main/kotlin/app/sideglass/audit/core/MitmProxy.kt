package app.sideglass.audit.core

import java.io.InputStream
import java.io.OutputStream
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.security.SecureRandom
import java.util.Collections
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.ssl.SNIHostName
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLParameters
import javax.net.ssl.SSLSocket

fun interface Attributor {
    fun attribute(srcIp: String, srcPort: Int, dstIp: String, dstPort: Int): String?
}

/**
 * Local proxy the VPN connects to. Cleartext HTTP is copied through.
 * HTTPS is decrypted with a certificate signed by [authority], then the call is opened upstream.
 */
class MitmProxy(
    private val authority: CertificateAuthority,
    private val onCall: (CapturedCall) -> Unit = {},
    var attributor: Attributor = Attributor { _, _, _, _ -> null },
    var protect: (Socket) -> Unit = {},
) {
    var upstream: (host: String, port: Int, tls: Boolean) -> Socket = { host, port, tls ->
        connectUpstream(host, port, tls)
    }
    private val running = AtomicBoolean(false)
    private var server: ServerSocket? = null
    private var acceptThread: Thread? = null
    val calls: MutableList<CapturedCall> = Collections.synchronizedList(mutableListOf())

    val port: Int get() = server?.localPort ?: 0

    fun start(): Int {
        val socket = ServerSocket()
        socket.reuseAddress = true
        socket.bind(InetSocketAddress("127.0.0.1", 0))
        server = socket
        running.set(true)
        acceptThread = Thread({
            while (running.get()) {
                val client = try {
                    socket.accept()
                } catch (_: Exception) {
                    break
                }
                client.tcpNoDelay = true
                Thread({ handle(client) }, "sg-proxy").apply { isDaemon = true }.start()
            }
        }, "sg-proxy-accept").apply { isDaemon = true }
        acceptThread?.start()
        return socket.localPort
    }

    fun close() {
        running.set(false)
        try {
            server?.close()
        } catch (_: Exception) {
        }
    }

    private fun handle(client: Socket) {
        var emitted = false
        var prelude: Prelude? = null
        try {
            client.soTimeout = 20_000
            val hello = Prelude.read(client.getInputStream())
            prelude = hello
            client.soTimeout = 0
            if (hello.tls) {
                val bridge = serverTls(client, hello.host)
                try {
                    bridge.handshake()
                    speak(hello, bridge.inputStream(), bridge.outputStream(), tls = true) { emitted = true }
                } finally {
                    bridge.close()
                }
            } else {
                speak(hello, client.getInputStream(), client.getOutputStream(), tls = false) { emitted = true }
            }
        } catch (e: Exception) {
            if (!emitted) {
                val origin = Http.origin(prelude?.tls == true, prelude?.host ?: "unknown", prelude?.port ?: 0)
                emit(
                    call(
                        prelude, method = "TLS", url = "$origin/", status = null, statusText = "",
                        version = "", requestHeaders = emptyList(), responseHeaders = emptyList(),
                        requestBody = BodyBytes(ByteArray(0), 0, false),
                        responseBody = BodyBytes(ByteArray(0), 0, false),
                        started = System.currentTimeMillis(), error = e.message ?: e.javaClass.simpleName,
                    ),
                )
            }
        } finally {
            try {
                client.close()
            } catch (_: Exception) {
            }
        }
    }

    private fun speak(
        prelude: Prelude,
        clientIn: InputStream,
        clientOut: OutputStream,
        tls: Boolean,
        emitted: () -> Unit,
    ) {
        var upstreamSocket: Socket? = null
        try {
            while (true) {
                val reqHead = try {
                    Http.readHead(clientIn)
                } catch (e: Exception) {
                    if (upstreamSocket == null) throw e
                    break
                } ?: break
                val (method, path, version) = Http.requestParts(reqHead.start)
                val started = System.currentTimeMillis()
                if (upstreamSocket == null || upstreamSocket.isClosed) {
                    upstreamSocket = upstream(prelude.host, prelude.port, tls)
                }
                val up = upstreamSocket
                up.getOutputStream().write(reqHead.raw)
                val reqKind = Http.bodyKind(reqHead.headers, request = true, method, null)
                val reqBody = Http.streamBody(clientIn, up.getOutputStream(), reqKind, Bodies.STORE_LIMIT)
                val respHead = Http.readHead(up.getInputStream()) ?: throw java.io.EOFException("server sent no response")
                clientOut.write(respHead.raw)
                clientOut.flush()
                val (respVersion, status, statusText) = Http.statusParts(respHead.start)
                val respKind = Http.bodyKind(respHead.headers, request = false, method, status)
                val respBody = Http.streamBody(up.getInputStream(), clientOut, respKind, Bodies.STORE_LIMIT)
                val host = Http.hostOf(reqHead.headers, prelude.host)
                val url = if (path.startsWith("http://") || path.startsWith("https://")) path
                else Http.origin(tls, host, prelude.port) + path
                val reqDecoded = Bodies.decode(reqHead.headers, reqBody.stored, reqBody.truncated)
                val respDecoded = Bodies.decode(respHead.headers, respBody.stored, respBody.truncated)
                emit(
                    call(
                        prelude, method, url, status, statusText, version, reqDecoded.headers, respDecoded.headers,
                        reqBody, respBody, started, error = null,
                    ).copy(
                        requestBody = reqDecoded.bytes,
                        responseBody = respDecoded.bytes,
                        requestEncoding = reqDecoded.decodedFrom,
                        responseEncoding = respDecoded.decodedFrom,
                    ),
                )
                emitted()
                if (closing(version, reqHead.headers) || closing(respVersion, respHead.headers)) break
            }
        } finally {
            try {
                upstreamSocket?.close()
            } catch (_: Exception) {
            }
        }
    }

    private fun call(
        prelude: Prelude?,
        method: String,
        url: String,
        status: Int?,
        statusText: String,
        version: String,
        requestHeaders: List<Pair<String, String>>,
        responseHeaders: List<Pair<String, String>>,
        requestBody: BodyBytes,
        responseBody: BodyBytes,
        started: Long,
        error: String?,
    ) = CapturedCall(
        startedAt = started,
        durationMs = (System.currentTimeMillis() - started).coerceAtLeast(0),
        method = method,
        url = url,
        status = status,
        statusText = statusText,
        httpVersion = version,
        requestHeaders = requestHeaders,
        responseHeaders = responseHeaders,
        requestBody = requestBody.stored,
        responseBody = responseBody.stored,
        requestBodySize = requestBody.size,
        responseBodySize = responseBody.size,
        requestTruncated = requestBody.truncated,
        responseTruncated = responseBody.truncated,
        app = prelude?.let { attributor.attribute(it.srcIp, it.srcPort, it.dstIp, it.port) },
        error = error,
    )

    private fun emit(call: CapturedCall) {
        calls.add(call)
        try {
            onCall(call)
        } catch (_: Exception) {
        }
    }

    private fun closing(version: String, headers: List<Pair<String, String>>): Boolean {
        val connection = Http.header(headers, "connection")?.lowercase() ?: ""
        if ("close" in connection) return true
        val v = version.removePrefix("HTTP/")
        return v.startsWith("1.0") && "keep-alive" !in connection
    }

    private fun serverTls(socket: Socket, host: String): TlsBridge {
        val leaf = authority.leaf(host)
        val context = SSLContext.getInstance("TLS")
        context.init(arrayOf(leaf.keyManager), null, SecureRandom())
        val engine = context.createSSLEngine()
        engine.useClientMode = false
        engine.needClientAuth = false
        val params = engine.sslParameters
        http1(params)
        engine.sslParameters = params
        return TlsBridge(socket, engine)
    }

    private fun connectUpstream(host: String, port: Int, tls: Boolean): Socket {
        if (!tls) {
            val socket = Socket()
            protect(socket)
            socket.tcpNoDelay = true
            socket.connect(InetSocketAddress(host, port), 15_000)
            return socket
        }
        val context = SSLContext.getInstance("TLS")
        context.init(null, null, SecureRandom())
        val socket = context.socketFactory.createSocket() as SSLSocket
        protect(socket)
        socket.tcpNoDelay = true
        val params = socket.sslParameters
        if (!isIp(host)) params.serverNames = listOf(SNIHostName(host))
        http1(params)
        socket.sslParameters = params
        socket.connect(InetSocketAddress(host, port), 15_000)
        socket.startHandshake()
        return socket
    }

    private fun isIp(host: String) = host.matches(Regex("\\d+\\.\\d+\\.\\d+\\.\\d+")) || host.contains(':')

    private fun http1(params: SSLParameters) {
        try {
            val method = SSLParameters::class.java.getMethod("setApplicationProtocols", Array<String>::class.java)
            method.invoke(params, arrayOf("http/1.1") as Any)
        } catch (_: Throwable) {
        }
    }
}
