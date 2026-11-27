package app.sideglass.audit.core

import java.io.EOFException
import java.io.InputStream
import java.io.OutputStream

/**
 * First bytes on a connection the VPN hands to the local proxy.
 * The app itself never sees this. It tells the proxy where the app was connecting.
 */
data class Prelude(
    val tls: Boolean,
    val host: String,
    val port: Int,
    val srcIp: String,
    val srcPort: Int,
    val dstIp: String,
) {
    fun write(out: OutputStream) {
        out.write(encode())
        out.flush()
    }

    fun encode(): ByteArray {
        val hostBytes = host.encodeToByteArray()
        val srcBytes = srcIp.encodeToByteArray()
        val dstBytes = dstIp.encodeToByteArray()
        require(hostBytes.size <= 255 && srcBytes.size <= 255 && dstBytes.size <= 255)
        val out = ByteArray(4 + 1 + 2 + 2 + 1 + hostBytes.size + 1 + srcBytes.size + 1 + dstBytes.size)
        out[0] = 'S'.code.toByte()
        out[1] = 'G'.code.toByte()
        out[2] = 'A'.code.toByte()
        out[3] = '1'.code.toByte()
        out[4] = if (tls) 1 else 0
        put16(out, 5, port)
        put16(out, 7, srcPort)
        var n = 9
        out[n++] = hostBytes.size.toByte()
        hostBytes.copyInto(out, n)
        n += hostBytes.size
        out[n++] = srcBytes.size.toByte()
        srcBytes.copyInto(out, n)
        n += srcBytes.size
        out[n++] = dstBytes.size.toByte()
        dstBytes.copyInto(out, n)
        return out
    }

    companion object {
        fun read(input: InputStream): Prelude {
            val magic = readFully(input, 4)
            if (magic[0] != 'S'.code.toByte() || magic[1] != 'G'.code.toByte() ||
                magic[2] != 'A'.code.toByte() || magic[3] != '1'.code.toByte()
            ) {
                throw IllegalArgumentException("not a sideglass capture connection")
            }
            val flags = readFully(input, 1)[0].toInt() and 0xff
            val ports = readFully(input, 4)
            val port = u16(ports, 0)
            val srcPort = u16(ports, 2)
            val host = readCounted(input)
            val srcIp = readCounted(input)
            val dstIp = readCounted(input)
            return Prelude(flags and 1 == 1, host, port, srcIp, srcPort, dstIp)
        }

        private fun readCounted(input: InputStream): String {
            val len = readFully(input, 1)[0].toInt() and 0xff
            return readFully(input, len).toString(Charsets.UTF_8)
        }

        private fun readFully(input: InputStream, n: Int): ByteArray {
            val out = ByteArray(n)
            var off = 0
            while (off < n) {
                val r = input.read(out, off, n - off)
                if (r < 0) throw EOFException("prelude ended early")
                off += r
            }
            return out
        }

        private fun put16(b: ByteArray, o: Int, v: Int) {
            b[o] = (v shr 8).toByte()
            b[o + 1] = v.toByte()
        }

        private fun u16(b: ByteArray, o: Int) = ((b[o].toInt() and 0xff) shl 8) or (b[o + 1].toInt() and 0xff)
    }
}
