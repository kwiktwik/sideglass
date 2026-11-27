package app.sideglass.audit.core

import java.io.ByteArrayOutputStream
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetSocketAddress
import java.net.Socket
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger
import kotlin.random.Random

/**
 * Userspace NAT in front of a VPN tun device.
 * Port 80 (and the configured plain ports) and, when decrypting, port 443 are handed to
 * [MitmProxy] with a [Prelude]. Everything else is relayed so the phone keeps working.
 * The app is excluded from the VPN, so sockets opened here do not loop back into the tun.
 */
class NatRelay(
    private val proxyPort: Int,
    private val plainPorts: Set<Int> = setOf(80, 8080, 8000),
    private val tlsPorts: Set<Int> = emptySet(),
    var blockQuic: Boolean = false,
    var recordAll: Boolean = false,
    private val send: (ByteArray) -> Unit,
    var attributor: Attributor = Attributor { _, _, _, _ -> null },
    var onConnect: (CapturedConnect) -> Unit = {},
    var prepare: (Socket) -> Unit = {},
    var prepareDatagram: (DatagramSocket) -> Unit = {},
    var connector: (String, Int) -> Socket = { host, port ->
        Socket().apply {
            tcpNoDelay = true
            prepare(this)
            connect(InetSocketAddress(host, port), 8_000)
        }
    },
) {
    val errors: MutableList<String> = java.util.Collections.synchronizedList(mutableListOf())
    private val dnsNames = ConcurrentHashMap<String, String>()
    private val flows = ConcurrentHashMap<String, Flow>()
    private val udpFlows = ConcurrentHashMap<String, UdpFlow>()
    private val quicLogged = ConcurrentHashMap.newKeySet<String>()
    private val ipId = AtomicInteger(1)
    private val flowSeq = AtomicInteger(0)
    private val sendLock = Any()
    private val pool = Executors.newCachedThreadPool { runnable ->
        Thread(runnable, "sg-nat").apply { isDaemon = true }
    }
    private val scheduler = Executors.newSingleThreadScheduledExecutor { runnable ->
        Thread(runnable, "sg-retx").apply { isDaemon = true }
    }
    @Volatile private var closed = false

    init {
        scheduler.scheduleAtFixedRate({ retransmit() }, 400, 400, java.util.concurrent.TimeUnit.MILLISECONDS)
    }

    fun note(ip: String, host: String) {
        dnsNames[ip] = host
    }

    fun onPacket(raw: ByteArray) {
        if (closed) return
        try {
            val ip = Packets.parse(raw) ?: return
            when (ip.protocol) {
                Packets.TCP -> onTcp(ip)
                Packets.UDP -> onUdp(ip)
                Packets.ICMP, Packets.ICMP6 -> Packets.icmpEchoReply(raw)?.let { emit(it) }
            }
        } catch (e: Exception) {
            errors += "packet ${e.message}"
        }
    }

    fun close() {
        closed = true
        scheduler.shutdownNow()
        for (flow in flows.values.toList()) destroy(flow, null)
        for (udp in udpFlows.values) {
            try {
                udp.socket.close()
            } catch (_: Exception) {
            }
        }
        udpFlows.clear()
        pool.shutdownNow()
    }

    private fun onTcp(ip: Packets.Parsed) {
        val tcp = ip.tcp ?: return
        val key = "${ip.src}:${tcp.srcPort}>${ip.dst}:${tcp.dstPort}"
        if (tcp.flags and Packets.SYN != 0 && tcp.flags and Packets.ACK == 0) {
            onSyn(ip, tcp, key)
            return
        }
        val flow = flows[key] ?: return
        if (tcp.flags and Packets.RST != 0) {
            destroy(flow, null)
            return
        }
        synchronized(flow.lock) {
            flow.touch = System.currentTimeMillis()
            if (tcp.flags and Packets.ACK != 0) ackLocked(flow, tcp.ack)
            if (tcp.payload.isNotEmpty()) payloadLocked(flow, tcp)
            if (tcp.flags and Packets.FIN != 0) finLocked(flow, tcp)
        }
    }

    private fun onSyn(ip: Packets.Parsed, tcp: Packets.Tcp, key: String) {
        val existing = flows[key]
        if (existing != null) {
            synchronized(existing.lock) {
                sendLocked(existing, existing.isn, existing.recvNext, Packets.SYN or Packets.ACK, ByteArray(0), Packets.mssOption(), 0)
            }
            return
        }
        if (flows.size > 400) return
        val isn = Random.nextInt()
        val mode = when {
            tcp.dstPort in tlsPorts -> Mode.TLS
            tcp.dstPort in plainPorts -> Mode.PLAIN
            else -> Mode.DIRECT
        }
        val flow = Flow(
            key = key,
            // The 4-tuple can be reused later in an audit, so the row id also carries a counter.
            id = "$key#${flowSeq.incrementAndGet()}",
            version = ip.version,
            srcIp = ip.src,
            dstIp = ip.dst,
            srcBytes = ip.srcBytes,
            dstBytes = ip.dstBytes,
            srcPort = tcp.srcPort,
            dstPort = tcp.dstPort,
            isn = isn,
            sendNext = isn + 1,
            recvNext = tcp.seq + 1,
            mode = mode,
            worker = Serial(pool) { errors += "flow $key ${it.message}" },
        )
        flows[key] = flow
        synchronized(flow.lock) {
            sendLocked(flow, isn, flow.recvNext, Packets.SYN or Packets.ACK, ByteArray(0), Packets.mssOption(), 1)
        }
        // Port 443 is logged once, when the ClientHello names the host (see sniff), or when the
        // flow ends without one. Other relayed ports have no SNI to wait for.
        if (mode == Mode.DIRECT && recordAll && tcp.dstPort != 443) pool.execute { logConnect(flow, null) }
        flow.worker.post { connect(flow) }
    }

    private fun connect(flow: Flow) {
        try {
            val socket = if (flow.mode == Mode.DIRECT) connector(flow.dstIp, flow.dstPort) else connector("127.0.0.1", proxyPort)
            flow.socket = socket
            flow.out = socket.getOutputStream()
            if (flow.mode == Mode.PLAIN) {
                val host = dnsNames[flow.dstIp] ?: flow.dstIp
                Prelude(false, host, flow.dstPort, flow.srcIp, flow.srcPort, flow.dstIp).write(flow.out!!)
                flow.preludeSent = true
            }
            startReader(flow)
            flushPending(flow)
        } catch (e: Exception) {
            destroy(flow, e.message ?: "connect failed")
        }
    }

    private fun payloadLocked(flow: Flow, tcp: Packets.Tcp) {
        if (tcp.seq != flow.recvNext) {
            if (tcp.seq - flow.recvNext < 0) sendLocked(flow, flow.sendNext, flow.recvNext, Packets.ACK, ByteArray(0), ByteArray(0), 0)
            return
        }
        if (flow.queued > 512 * 1024) return
        flow.recvNext += tcp.payload.size
        flow.queued += tcp.payload.size
        sendLocked(flow, flow.sendNext, flow.recvNext, Packets.ACK, ByteArray(0), ByteArray(0), 0)
        val copy = tcp.payload.copyOf()
        flow.worker.post { accept(flow, copy) }
    }

    private fun accept(flow: Flow, bytes: ByteArray) {
        try {
            val out = flow.out
            if (out == null) {
                flow.early.write(bytes)
                synchronized(flow.lock) {
                    flow.queued -= bytes.size
                    flow.lock.notifyAll()
                }
                return
            }
            if (flow.mode == Mode.DIRECT) {
                sniff(flow, bytes)
                out.write(bytes)
                out.flush()
            } else if (!flow.preludeSent) {
                flow.pending.write(bytes)
                val buffered = flow.pending.toByteArray()
                var ready = flow.mode == Mode.PLAIN
                if (flow.mode == Mode.TLS) {
                    when (val sni = TlsHello.parse(buffered)) {
                        is TlsHello.Sni.Found -> {
                            flow.sni = sni.name
                            ready = true
                        }
                        TlsHello.Sni.Absent -> ready = true
                        TlsHello.Sni.NeedMore -> ready = buffered.size >= 16 * 1024
                    }
                }
                if (ready) {
                    val host = flow.sni ?: dnsNames[flow.dstIp] ?: flow.dstIp
                    Prelude(flow.mode == Mode.TLS, host, flow.dstPort, flow.srcIp, flow.srcPort, flow.dstIp).write(out)
                    flow.preludeSent = true
                    flow.pending.reset()
                    if (buffered.isNotEmpty()) out.write(buffered)
                    out.flush()
                }
            } else {
                out.write(bytes)
                out.flush()
            }
        } catch (e: Exception) {
            destroy(flow, e.message)
            return
        }
        synchronized(flow.lock) {
            flow.queued -= bytes.size
            flow.lock.notifyAll()
        }
    }

    private fun flushPending(flow: Flow) {
        val early = flow.early.toByteArray()
        if (early.isNotEmpty()) {
            flow.early.reset()
            accept(flow, early)
        }
    }

    private fun sniff(flow: Flow, bytes: ByteArray) {
        if (flow.sniChecked) return
        flow.sniBuf.write(bytes)
        when (val sni = TlsHello.parse(flow.sniBuf.toByteArray())) {
            is TlsHello.Sni.Found -> {
                flow.sniChecked = true
                flow.sni = sni.name
            }
            TlsHello.Sni.Absent -> flow.sniChecked = true
            TlsHello.Sni.NeedMore -> if (flow.sniBuf.size() > 16 * 1024) flow.sniChecked = true
        }
        if (flow.sniChecked) {
            flow.sniBuf.reset()
            // On 443 this is the first row; elsewhere (recordAll) it updates the row with the SNI host.
            if (flow.dstPort == 443 || flow.sni != null) logConnect(flow, null, update = flow.sni != null)
        }
    }

    private fun finLocked(flow: Flow, tcp: Packets.Tcp) {
        if (tcp.seq + tcp.payload.size != flow.recvNext) return
        if (flow.peerFin) return
        flow.peerFin = true
        flow.recvNext += 1
        sendLocked(flow, flow.sendNext, flow.recvNext, Packets.ACK, ByteArray(0), ByteArray(0), 0)
        try {
            flow.socket?.shutdownOutput()
        } catch (_: Exception) {
        }
    }

    private fun startReader(flow: Flow) {
        pool.execute {
            val buf = ByteArray(2048)
            try {
                val input = flow.socket!!.getInputStream()
                while (flow.open) {
                    val n = input.read(buf)
                    if (n < 0) break
                    if (n > 0) sendData(flow, buf.copyOf(n))
                }
            } catch (_: Exception) {
            }
            synchronized(flow.lock) {
                if (!flow.open || flow.finSent) return@execute
                flow.finSent = true
                sendLocked(flow, flow.sendNext, flow.recvNext, Packets.ACK or Packets.FIN, ByteArray(0), ByteArray(0), 1)
                flow.sendNext += 1
            }
        }
    }

    private fun sendData(flow: Flow, bytes: ByteArray) {
        var off = 0
        while (off < bytes.size) {
            var stalled = false
            synchronized(flow.lock) {
                var spins = 0
                while (flow.open && flow.unacked > 32_000) {
                    flow.lock.wait(400)
                    if (++spins > 50) {
                        stalled = true
                        return@synchronized
                    }
                }
                if (!flow.open) return
                val n = minOf(1160, bytes.size - off)
                val chunk = bytes.copyOfRange(off, off + n)
                sendLocked(flow, flow.sendNext, flow.recvNext, Packets.ACK or Packets.PSH, chunk, ByteArray(0), n)
                flow.sendNext += n
                off += n
            }
            if (stalled) {
                // The client stopped acknowledging. Dropping the rest of this chunk would leave a
                // hole in the stream, so reset the connection instead.
                destroy(flow, "client stopped reading")
                return
            }
        }
    }

    private fun ackLocked(flow: Flow, ack: Int) {
        val left = ArrayDeque<Inflight>()
        for (seg in flow.inflight) {
            val end = seg.seq + seg.count
            val fully = (ack - end) >= 0 && (ack - seg.seq) > 0
            if (fully) flow.unacked -= seg.count else left.add(seg)
        }
        flow.inflight = left
        flow.lock.notifyAll()
    }

    private fun sendLocked(
        flow: Flow,
        seq: Int,
        ack: Int,
        flags: Int,
        payload: ByteArray,
        options: ByteArray,
        seqLen: Int,
    ) {
        val packet = if (flow.version == 4) {
            Packets.tcp4(flow.dstBytes, flow.srcBytes, flow.dstPort, flow.srcPort, seq, ack, flags, payload, options = options, id = ipId.getAndIncrement())
        } else {
            Packets.tcp6(flow.dstBytes, flow.srcBytes, flow.dstPort, flow.srcPort, seq, ack, flags, payload, options = options)
        }
        emit(packet)
        if (seqLen > 0) {
            flow.inflight.add(Inflight(seq, seqLen, flags, payload, System.currentTimeMillis(), 0))
            flow.unacked += seqLen
        }
    }

    private fun retransmit() {
        if (closed) return
        val now = System.currentTimeMillis()
        for (flow in flows.values) {
            synchronized(flow.lock) {
                if (!flow.open) return@synchronized
                if (now - flow.touch > 120_000) {
                    destroy(flow, null)
                    return@synchronized
                }
                val seg = flow.inflight.firstOrNull() ?: return@synchronized
                if (now - seg.sentAt < 500) return@synchronized
                seg.tries += 1
                seg.sentAt = now
                if (seg.tries > 8) {
                    destroy(flow, "no acknowledgement")
                    return@synchronized
                }
                val flags = seg.flags
                sendOnly(flow, seg.seq, flow.recvNext, flags, seg.payload)
            }
        }
    }

    private fun sendOnly(flow: Flow, seq: Int, ack: Int, flags: Int, payload: ByteArray) {
        val options = if (flags and Packets.SYN != 0) Packets.mssOption() else ByteArray(0)
        val packet = if (flow.version == 4) {
            Packets.tcp4(flow.dstBytes, flow.srcBytes, flow.dstPort, flow.srcPort, seq, ack, flags, payload, options = options, id = ipId.getAndIncrement())
        } else {
            Packets.tcp6(flow.dstBytes, flow.srcBytes, flow.dstPort, flow.srcPort, seq, ack, flags, payload, options = options)
        }
        emit(packet)
    }

    private fun destroy(flow: Flow, error: String?) {
        val remove = synchronized(flow.lock) {
            if (!flow.open) false else {
                flow.open = false
                flow.lock.notifyAll()
                true
            }
        }
        if (!remove) return
        flows.remove(flow.key, flow)
        try {
            synchronized(flow.lock) {
                sendLocked(flow, flow.sendNext, flow.recvNext, Packets.RST or Packets.ACK, ByteArray(0), ByteArray(0), 0)
            }
        } catch (_: Exception) {
        }
        try {
            flow.socket?.close()
        } catch (_: Exception) {
        }
        // An error updates the row already logged (same id); a 443 flow that ended before its
        // ClientHello is logged here for the first time.
        if (error != null || (flow.mode == Mode.DIRECT && flow.dstPort == 443 && !flow.logged)) logConnect(flow, error)
    }

    private fun logConnect(flow: Flow, error: String?, update: Boolean = false) {
        if (!recordAll && flow.dstPort != 443 && error == null && flow.sni == null) return
        synchronized(flow.lock) {
            if (error == null && !update && flow.logged) return
            flow.logged = true
        }
        val host = flow.sni ?: dnsNames[flow.dstIp] ?: flow.dstIp
        try {
            onConnect(
                CapturedConnect(
                    id = flow.id,
                    startedAt = flow.started,
                    host = host,
                    ip = flow.dstIp,
                    port = flow.dstPort,
                    protocol = "tcp",
                    tls = flow.mode == Mode.TLS || flow.dstPort == 443 || flow.sni != null,
                    app = runCatching { attributor.attribute(flow.srcIp, flow.srcPort, flow.dstIp, flow.dstPort) }.getOrNull(),
                    error = error,
                ),
            )
        } catch (e: Exception) {
            errors += "connect log ${e.message}"
        }
    }

    private fun onUdp(ip: Packets.Parsed) {
        val udp = ip.udp ?: return
        if (udp.dstPort == 53) {
            pool.execute { dns(ip, udp) }
            return
        }
        if (blockQuic && udp.dstPort == 443) {
            if (quicLogged.add(ip.dst)) {
                val host = dnsNames[ip.dst] ?: ip.dst
                onConnect(
                    CapturedConnect(
                        startedAt = System.currentTimeMillis(),
                        host = host,
                        ip = ip.dst,
                        port = 443,
                        protocol = "udp",
                        tls = true,
                        quic = true,
                        app = null,
                        error = "HTTP/3 blocked so the app retries over TLS",
                    ),
                )
            }
            return
        }
        if (recordAll || udp.dstPort == 443) {
            val id = "${ip.src}:${udp.srcPort}>${ip.dst}:${udp.dstPort}"
            if (quicLogged.add(id)) {
                onConnect(
                    CapturedConnect(
                        id = id,
                        startedAt = System.currentTimeMillis(),
                        host = dnsNames[ip.dst] ?: ip.dst,
                        ip = ip.dst,
                        port = udp.dstPort,
                        protocol = "udp",
                        tls = udp.dstPort == 443,
                        quic = udp.dstPort == 443,
                        app = null,
                        error = null,
                    ),
                )
            }
        }
        forwardUdp(ip, udp)
    }

    private fun dns(ip: Packets.Parsed, udp: Packets.Udp) {
        val socket = DatagramSocket()
        try {
            prepareDatagram(socket)
            socket.soTimeout = 3_000
            val server = java.net.InetAddress.getByName(ip.dst)
            socket.send(DatagramPacket(udp.payload, udp.payload.size, server, 53))
            val buf = ByteArray(4096)
            val response = DatagramPacket(buf, buf.size)
            socket.receive(response)
            val message = buf.copyOf(response.length)
            for ((name, addr) in Dns.answers(message)) dnsNames[addr] = name.trimEnd('.')
            replyUdp(ip, udp, message)
        } catch (e: Exception) {
            errors += "dns ${e.message}"
        } finally {
            socket.close()
        }
    }

    private fun forwardUdp(ip: Packets.Parsed, udp: Packets.Udp) {
        val key = "${ip.src}:${udp.srcPort}>${ip.dst}:${udp.dstPort}"
        val flow = udpFlows.computeIfAbsent(key) {
            val socket = DatagramSocket()
            prepareDatagram(socket)
            socket.soTimeout = 1_000
            UdpFlow(socket, ip, udp.srcPort, udp.dstPort).also { created ->
                pool.execute {
                    val buf = ByteArray(4096)
                    try {
                        while (!closed) {
                            val packet = DatagramPacket(buf, buf.size)
                            try {
                                socket.receive(packet)
                            } catch (_: java.net.SocketTimeoutException) {
                                if (System.currentTimeMillis() - created.touch > 20_000) break
                                continue
                            }
                            created.touch = System.currentTimeMillis()
                            replyUdp(ip, udp, buf.copyOf(packet.length))
                        }
                    } catch (_: Exception) {
                    } finally {
                        socket.close()
                        udpFlows.remove(key, created)
                    }
                }
            }
        }
        flow.touch = System.currentTimeMillis()
        try {
            flow.socket.send(DatagramPacket(udp.payload, udp.payload.size, java.net.InetAddress.getByName(ip.dst), udp.dstPort))
        } catch (e: Exception) {
            errors += "udp ${e.message}"
        }
    }

    private fun replyUdp(ip: Packets.Parsed, udp: Packets.Udp, payload: ByteArray) {
        val packet = if (ip.version == 4) {
            Packets.udp4(ip.dstBytes, ip.srcBytes, udp.dstPort, udp.srcPort, payload, ipId.getAndIncrement())
        } else {
            Packets.udp6(ip.dstBytes, ip.srcBytes, udp.dstPort, udp.srcPort, payload)
        }
        emit(packet)
    }

    private fun emit(packet: ByteArray) {
        synchronized(sendLock) { send(packet) }
    }

    private enum class Mode { DIRECT, PLAIN, TLS }

    private class Inflight(
        val seq: Int,
        val count: Int,
        val flags: Int,
        val payload: ByteArray,
        var sentAt: Long,
        var tries: Int,
    )

    private class Flow(
        val key: String,
        val id: String,
        val version: Int,
        val srcIp: String,
        val dstIp: String,
        val srcBytes: ByteArray,
        val dstBytes: ByteArray,
        val srcPort: Int,
        val dstPort: Int,
        val isn: Int,
        var sendNext: Int,
        var recvNext: Int,
        val mode: Mode,
        val worker: Serial,
    ) {
        val lock = Object()
        val started = System.currentTimeMillis()
        var touch = started
        var socket: Socket? = null
        var out: java.io.OutputStream? = null
        var inflight = ArrayDeque<Inflight>()
        var unacked = 0
        var queued = 0
        var open = true
        var finSent = false
        var peerFin = false
        var preludeSent = false
        var sni: String? = null
        var sniChecked = false
        /** A connect row has been emitted for this flow. Later rows with its id are updates. */
        var logged = false
        val pending = ByteArrayOutputStream()
        val early = ByteArrayOutputStream()
        val sniBuf = ByteArrayOutputStream()
    }

    private class UdpFlow(val socket: DatagramSocket, val ip: Packets.Parsed, val srcPort: Int, val dstPort: Int) {
        @Volatile var touch = System.currentTimeMillis()
    }
}

/** One queue so a flow's socket writes stay in order, without blocking other flows. */
private class Serial(
    private val pool: java.util.concurrent.ExecutorService,
    private val onError: (Throwable) -> Unit,
) {
    private val queue = ArrayDeque<() -> Unit>()
    private var running = false
    private val lock = Any()

    fun post(block: () -> Unit) {
        synchronized(lock) {
            queue.add(block)
            if (running) return
            running = true
        }
        pool.execute { loop() }
    }

    private fun loop() {
        while (true) {
            val task = synchronized(lock) {
                val next = queue.removeFirstOrNull() as (() -> Unit)?
                if (next == null) running = false
                next
            } ?: return
            try {
                task()
            } catch (t: Throwable) {
                onError(t)
            }
        }
    }
}
