package app.sideglass.audit.core

import java.net.InetAddress

/**
 * IPv4 and IPv6 packets for the on-device capture VPN.
 * Checksums are computed for packets we send. Packets we receive are accepted
 * even when the checksum is missing, which some tunnel devices do.
 */
object Packets {
    const val TCP = 6
    const val UDP = 17
    const val ICMP = 1
    const val ICMP6 = 58

    const val FIN = 0x01
    const val SYN = 0x02
    const val RST = 0x04
    const val PSH = 0x08
    const val ACK = 0x10

    data class Tcp(
        val srcPort: Int,
        val dstPort: Int,
        val seq: Int,
        val ack: Int,
        val flags: Int,
        val window: Int,
        val payload: ByteArray,
    )

    data class Udp(val srcPort: Int, val dstPort: Int, val payload: ByteArray)

    data class Parsed(
        val version: Int,
        val protocol: Int,
        val src: String,
        val dst: String,
        val srcBytes: ByteArray,
        val dstBytes: ByteArray,
        val headerLength: Int,
        val tcp: Tcp? = null,
        val udp: Udp? = null,
        val icmpEchoId: Int? = null,
        val icmpEchoSeq: Int? = null,
        val icmpEchoPayload: ByteArray? = null,
    )

    fun parse(packet: ByteArray): Parsed? {
        if (packet.size < 20) return null
        val version = (packet[0].toInt() ushr 4) and 0xf
        return when (version) {
            4 -> parse4(packet)
            6 -> parse6(packet)
            else -> null
        }
    }

    fun tcp4(
        src: ByteArray,
        dst: ByteArray,
        srcPort: Int,
        dstPort: Int,
        seq: Int,
        ack: Int,
        flags: Int,
        payload: ByteArray = ByteArray(0),
        window: Int = 65535,
        options: ByteArray = ByteArray(0),
        id: Int = 1,
    ): ByteArray {
        val tcp = tcpHeader(src, dst, srcPort, dstPort, seq, ack, flags, payload, window, options, v6 = false)
        return ipv4(src, dst, TCP, tcp, id)
    }

    fun tcp6(
        src: ByteArray,
        dst: ByteArray,
        srcPort: Int,
        dstPort: Int,
        seq: Int,
        ack: Int,
        flags: Int,
        payload: ByteArray = ByteArray(0),
        window: Int = 65535,
        options: ByteArray = ByteArray(0),
    ): ByteArray {
        val tcp = tcpHeader(src, dst, srcPort, dstPort, seq, ack, flags, payload, window, options, v6 = true)
        return ipv6(src, dst, TCP, tcp)
    }

    fun udp4(src: ByteArray, dst: ByteArray, srcPort: Int, dstPort: Int, payload: ByteArray, id: Int = 1): ByteArray {
        val udp = udpHeader(src, dst, srcPort, dstPort, payload, v6 = false)
        return ipv4(src, dst, UDP, udp, id)
    }

    fun udp6(src: ByteArray, dst: ByteArray, srcPort: Int, dstPort: Int, payload: ByteArray): ByteArray {
        val udp = udpHeader(src, dst, srcPort, dstPort, payload, v6 = true)
        return ipv6(src, dst, UDP, udp)
    }

    /** MSS option, padded to a 4-byte boundary. Advertised on SYN-ACK. */
    fun mssOption(mss: Int = 1160): ByteArray =
        byteArrayOf(2, 4, (mss shr 8).toByte(), (mss and 0xff).toByte())

    fun icmpEchoReply(request: ByteArray): ByteArray? {
        val parsed = parse(request) ?: return null
        val id = parsed.icmpEchoId ?: return null
        val seq = parsed.icmpEchoSeq ?: return null
        val body = parsed.icmpEchoPayload ?: ByteArray(0)
        return if (parsed.version == 4) {
            val icmp = icmpMessage(0, 0, id, seq, body)
            ipv4(parsed.dstBytes, parsed.srcBytes, ICMP, icmp, 1)
        } else {
            val icmp = icmpMessage(129, 0, id, seq, body)
            // ICMPv6 checksum covers a pseudo-header.
            icmp6Checksum(parsed.dstBytes, parsed.srcBytes, icmp)
            ipv6(parsed.dstBytes, parsed.srcBytes, ICMP6, icmp)
        }
    }

    private fun parse4(packet: ByteArray): Parsed? {
        val ihl = (packet[0].toInt() and 0xf) * 4
        if (ihl < 20 || packet.size < ihl) return null
        val total = u16(packet, 2)
        if (total < ihl || total > packet.size) return null
        val protocol = packet[9].toInt() and 0xff
        val srcBytes = packet.copyOfRange(12, 16)
        val dstBytes = packet.copyOfRange(16, 20)
        val src = ipString(srcBytes)
        val dst = ipString(dstBytes)
        return transport(4, protocol, src, dst, srcBytes, dstBytes, ihl, packet, total)
    }

    private fun parse6(packet: ByteArray): Parsed? {
        if (packet.size < 40) return null
        val payloadLen = u16(packet, 4)
        val end = 40 + payloadLen
        if (end > packet.size) return null
        var next = packet[6].toInt() and 0xff
        var off = 40
        while (next == 0 || next == 43 || next == 44 || next == 60) {
            if (next == 44) return null
            if (off + 2 > end) return null
            val hdrLen = ((packet[off + 1].toInt() and 0xff) + 1) * 8
            if (off + hdrLen > end) return null
            next = packet[off].toInt() and 0xff
            off += hdrLen
        }
        val srcBytes = packet.copyOfRange(8, 24)
        val dstBytes = packet.copyOfRange(24, 40)
        return transport(6, next, ipString(srcBytes), ipString(dstBytes), srcBytes, dstBytes, off, packet, end)
    }

    private fun transport(
        version: Int,
        protocol: Int,
        src: String,
        dst: String,
        srcBytes: ByteArray,
        dstBytes: ByteArray,
        headerLength: Int,
        packet: ByteArray,
        end: Int,
    ): Parsed? {
        if (protocol == TCP) {
            if (end - headerLength < 20) return null
            val dataOffset = ((packet[headerLength + 12].toInt() ushr 4) and 0xf) * 4
            if (dataOffset < 20 || headerLength + dataOffset > end) return null
            val payload = packet.copyOfRange(headerLength + dataOffset, end)
            return Parsed(
                version, protocol, src, dst, srcBytes, dstBytes, headerLength,
                tcp = Tcp(
                    srcPort = u16(packet, headerLength),
                    dstPort = u16(packet, headerLength + 2),
                    seq = i32(packet, headerLength + 4),
                    ack = i32(packet, headerLength + 8),
                    flags = packet[headerLength + 13].toInt() and 0xff,
                    window = u16(packet, headerLength + 14),
                    payload = payload,
                ),
            )
        }
        if (protocol == UDP) {
            if (end - headerLength < 8) return null
            val len = u16(packet, headerLength + 4)
            val payloadEnd = (headerLength + len).coerceAtMost(end)
            if (payloadEnd < headerLength + 8) return null
            return Parsed(
                version, protocol, src, dst, srcBytes, dstBytes, headerLength,
                udp = Udp(
                    u16(packet, headerLength),
                    u16(packet, headerLength + 2),
                    packet.copyOfRange(headerLength + 8, payloadEnd),
                ),
            )
        }
        if ((protocol == ICMP || protocol == ICMP6) && end - headerLength >= 8) {
            val type = packet[headerLength].toInt() and 0xff
            val echo = type == 8 || type == 128
            return Parsed(
                version, protocol, src, dst, srcBytes, dstBytes, headerLength,
                icmpEchoId = if (echo) u16(packet, headerLength + 4) else null,
                icmpEchoSeq = if (echo) u16(packet, headerLength + 6) else null,
                icmpEchoPayload = if (echo) packet.copyOfRange(headerLength + 8, end) else null,
            )
        }
        return Parsed(version, protocol, src, dst, srcBytes, dstBytes, headerLength)
    }

    private fun ipv4(src: ByteArray, dst: ByteArray, protocol: Int, payload: ByteArray, id: Int): ByteArray {
        val out = ByteArray(20 + payload.size)
        out[0] = 0x45
        put16(out, 2, out.size)
        put16(out, 4, id and 0xffff)
        put16(out, 6, 0x4000)
        out[8] = 64
        out[9] = protocol.toByte()
        src.copyInto(out, 12)
        dst.copyInto(out, 16)
        put16(out, 10, checksum(out, 0, 20))
        payload.copyInto(out, 20)
        return out
    }

    private fun ipv6(src: ByteArray, dst: ByteArray, protocol: Int, payload: ByteArray): ByteArray {
        val out = ByteArray(40 + payload.size)
        out[0] = 0x60
        put16(out, 4, payload.size)
        out[6] = protocol.toByte()
        out[7] = 64
        src.copyInto(out, 8)
        dst.copyInto(out, 24)
        payload.copyInto(out, 40)
        return out
    }

    private fun tcpHeader(
        src: ByteArray,
        dst: ByteArray,
        srcPort: Int,
        dstPort: Int,
        seq: Int,
        ack: Int,
        flags: Int,
        payload: ByteArray,
        window: Int,
        options: ByteArray,
        v6: Boolean,
    ): ByteArray {
        require(options.size % 4 == 0)
        val tcp = ByteArray(20 + options.size + payload.size)
        put16(tcp, 0, srcPort)
        put16(tcp, 2, dstPort)
        put32(tcp, 4, seq)
        put32(tcp, 8, ack)
        tcp[12] = (((20 + options.size) / 4) shl 4).toByte()
        tcp[13] = flags.toByte()
        put16(tcp, 14, window)
        if (options.isNotEmpty()) options.copyInto(tcp, 20)
        if (payload.isNotEmpty()) payload.copyInto(tcp, 20 + options.size)
        val sum = transportChecksum(src, dst, TCP, tcp, v6)
        put16(tcp, 16, sum)
        return tcp
    }

    private fun udpHeader(
        src: ByteArray,
        dst: ByteArray,
        srcPort: Int,
        dstPort: Int,
        payload: ByteArray,
        v6: Boolean,
    ): ByteArray {
        val udp = ByteArray(8 + payload.size)
        put16(udp, 0, srcPort)
        put16(udp, 2, dstPort)
        put16(udp, 4, udp.size)
        payload.copyInto(udp, 8)
        var sum = transportChecksum(src, dst, UDP, udp, v6)
        // A UDP checksum of 0 means "not present" on IPv4, so the real zero is stored as 0xffff.
        if (!v6 && sum == 0) sum = 0xffff
        put16(udp, 6, sum)
        return udp
    }

    private fun icmpMessage(type: Int, code: Int, id: Int, seq: Int, body: ByteArray): ByteArray {
        val out = ByteArray(8 + body.size)
        out[0] = type.toByte()
        out[1] = code.toByte()
        put16(out, 4, id)
        put16(out, 6, seq)
        body.copyInto(out, 8)
        put16(out, 2, checksum(out, 0, out.size))
        return out
    }

    private fun icmp6Checksum(src: ByteArray, dst: ByteArray, icmp: ByteArray) {
        put16(icmp, 2, 0)
        put16(icmp, 2, transportChecksum(src, dst, ICMP6, icmp, v6 = true))
    }

    private fun transportChecksum(src: ByteArray, dst: ByteArray, protocol: Int, segment: ByteArray, v6: Boolean): Int {
        var sum = 0
        sum = add(sum, src)
        sum = add(sum, dst)
        if (v6) {
            sum += segment.size ushr 16
            sum += segment.size and 0xffff
        } else {
            sum += protocol
            sum += segment.size
        }
        if (v6) sum += protocol
        sum = add(sum, segment)
        return finish(sum)
    }

    internal fun checksum(data: ByteArray, offset: Int, length: Int): Int = finish(add(0, data, offset, length))

    private fun add(initial: Int, data: ByteArray, offset: Int = 0, length: Int = data.size): Int {
        var sum = initial
        var i = offset
        var left = length
        while (left > 1) {
            sum += ((data[i].toInt() and 0xff) shl 8) or (data[i + 1].toInt() and 0xff)
            i += 2
            left -= 2
        }
        if (left == 1) sum += (data[i].toInt() and 0xff) shl 8
        return sum
    }

    private fun finish(sum0: Int): Int {
        var sum = sum0
        while (sum ushr 16 != 0) sum = (sum and 0xffff) + (sum ushr 16)
        return sum.inv() and 0xffff
    }

    private fun ipString(bytes: ByteArray): String =
        InetAddress.getByAddress(bytes).hostAddress ?: bytes.joinToString(".")

    private fun u16(b: ByteArray, o: Int) = ((b[o].toInt() and 0xff) shl 8) or (b[o + 1].toInt() and 0xff)
    private fun i32(b: ByteArray, o: Int) =
        ((b[o].toInt() and 0xff) shl 24) or ((b[o + 1].toInt() and 0xff) shl 16) or
            ((b[o + 2].toInt() and 0xff) shl 8) or (b[o + 3].toInt() and 0xff)

    private fun put16(b: ByteArray, o: Int, v: Int) {
        b[o] = (v shr 8).toByte()
        b[o + 1] = v.toByte()
    }

    private fun put32(b: ByteArray, o: Int, v: Int) {
        b[o] = (v shr 24).toByte()
        b[o + 1] = (v shr 16).toByte()
        b[o + 2] = (v shr 8).toByte()
        b[o + 3] = v.toByte()
    }
}
