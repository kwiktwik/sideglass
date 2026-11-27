package app.sideglass.audit.core

import java.io.EOFException
import java.io.InputStream
import java.io.OutputStream
import java.net.Socket
import java.nio.ByteBuffer
import javax.net.ssl.SSLEngine
import javax.net.ssl.SSLEngineResult

/**
 * Runs a JSSE [SSLEngine] on an already-connected socket.
 * The capture proxy speaks TLS to the app on the same socket that carried the prelude.
 */
internal class TlsBridge(
    private val socket: Socket,
    private val engine: SSLEngine,
) : AutoCloseable {
    private val rawIn = socket.getInputStream()
    private val rawOut = socket.getOutputStream()
    private var packetSize = engine.session.packetBufferSize.coerceAtLeast(17 * 1024)
    private var appSize = engine.session.applicationBufferSize.coerceAtLeast(17 * 1024)
    private var peerNet: ByteBuffer = ByteBuffer.allocate(packetSize)
    private val pending = ArrayDeque<ByteArray>()
    private var pendingOff = 0
    private var closed = false

    fun handshake() {
        engine.beginHandshake()
        var spins = 0
        while (true) {
            val status = engine.handshakeStatus
            if (status == SSLEngineResult.HandshakeStatus.FINISHED ||
                status == SSLEngineResult.HandshakeStatus.NOT_HANDSHAKING
            ) {
                return
            }
            if (++spins > 200) throw java.io.IOException("TLS handshake made no progress ($status)")
            when (status) {
                SSLEngineResult.HandshakeStatus.NEED_TASK -> runTasks()
                SSLEngineResult.HandshakeStatus.NEED_WRAP -> wrap(ByteBuffer.allocate(0))
                SSLEngineResult.HandshakeStatus.NEED_UNWRAP -> unwrap(block = true)
                else -> throw java.io.IOException("TLS handshake status $status")
            }
        }
    }

    fun inputStream(): InputStream = object : InputStream() {
        override fun read(): Int {
            val one = ByteArray(1)
            val n = read(one, 0, 1)
            return if (n < 0) -1 else one[0].toInt() and 0xff
        }

        override fun read(b: ByteArray, off: Int, len: Int): Int = this@TlsBridge.read(b, off, len)
    }

    fun outputStream(): OutputStream = object : OutputStream() {
        override fun write(b: Int) = write(byteArrayOf(b.toByte()), 0, 1)
        override fun write(b: ByteArray, off: Int, len: Int) = this@TlsBridge.write(b, off, len)
        override fun flush() = rawOut.flush()
    }

    override fun close() {
        if (closed) return
        closed = true
        try {
            engine.closeOutbound()
            wrap(ByteBuffer.allocate(0))
        } catch (_: Exception) {
        } finally {
            try {
                socket.close()
            } catch (_: Exception) {
            }
        }
    }

    private fun read(dst: ByteArray, off: Int, len: Int): Int {
        if (len == 0) return 0
        while (queued() == 0 && !closed) {
            val before = engine.handshakeStatus
            unwrap(block = true)
            if (queued() == 0 && engine.isInboundDone) return -1
            if (queued() == 0 && before == engine.handshakeStatus && engine.handshakeStatus == SSLEngineResult.HandshakeStatus.NOT_HANDSHAKING) {
                // unwrap made no application data. If the peer is idle, read() already blocked inside unwrap.
            }
        }
        if (queued() == 0) return -1
        var written = 0
        while (written < len && queued() > 0) {
            val chunk = pending.first()
            val n = minOf(len - written, chunk.size - pendingOff)
            chunk.copyInto(dst, off + written, pendingOff, pendingOff + n)
            pendingOff += n
            written += n
            if (pendingOff >= chunk.size) {
                pending.removeFirst()
                pendingOff = 0
            }
        }
        return written
    }

    private fun write(src: ByteArray, off: Int, len: Int) {
        var at = off
        var left = len
        while (left > 0) {
            val slice = ByteBuffer.wrap(src, at, left)
            val consumed = wrap(slice)
            if (consumed == 0) throw java.io.IOException("TLS write made no progress")
            at += consumed
            left -= consumed
        }
        rawOut.flush()
    }

    private fun wrap(src: ByteBuffer): Int {
        val out = ByteBuffer.allocate(packetSize)
        val result = engine.wrap(src, out)
        runTasks()
        if (result.bytesProduced() > 0) {
            out.flip()
            val bytes = ByteArray(out.remaining())
            out.get(bytes)
            rawOut.write(bytes)
            rawOut.flush()
        }
        when (result.status) {
            SSLEngineResult.Status.BUFFER_OVERFLOW -> packetSize *= 2
            SSLEngineResult.Status.CLOSED -> if (result.bytesProduced() == 0 && src.hasRemaining()) throw EOFException("TLS closed")
            else -> Unit
        }
        if (engine.handshakeStatus == SSLEngineResult.HandshakeStatus.NEED_TASK) runTasks()
        if (engine.handshakeStatus == SSLEngineResult.HandshakeStatus.NEED_UNWRAP) unwrap(block = true)
        return result.bytesConsumed()
    }

    private fun unwrap(block: Boolean) {
        if (peerNet.position() == 0 && block) readNet()
        peerNet.flip()
        val app = ByteBuffer.allocate(appSize)
        val result = try {
            engine.unwrap(peerNet, app)
        } finally {
            peerNet.compact()
        }
        runTasks()
        when (result.status) {
            SSLEngineResult.Status.BUFFER_UNDERFLOW -> if (block) readNet()
            SSLEngineResult.Status.BUFFER_OVERFLOW -> appSize *= 2
            SSLEngineResult.Status.CLOSED -> closed = true
            SSLEngineResult.Status.OK -> if (result.bytesProduced() > 0) {
                app.flip()
                val bytes = ByteArray(app.remaining())
                app.get(bytes)
                pending.addLast(bytes)
            }
        }
    }

    private fun readNet() {
        if (peerNet.remaining() == 0) {
            val bigger = ByteBuffer.allocate(peerNet.capacity() * 2)
            peerNet.flip()
            bigger.put(peerNet)
            peerNet = bigger
            packetSize = bigger.capacity()
        }
        val tmp = ByteArray(peerNet.remaining().coerceAtMost(16 * 1024))
        val n = rawIn.read(tmp)
        if (n < 0) throw EOFException("TLS peer closed")
        peerNet.put(tmp, 0, n)
    }

    private fun queued(): Int = pending.sumOf { it.size } - pendingOff

    private fun runTasks() {
        while (true) {
            val task = engine.delegatedTask ?: break
            task.run()
        }
    }
}
