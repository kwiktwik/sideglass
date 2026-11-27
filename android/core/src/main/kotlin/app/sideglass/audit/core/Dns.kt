package app.sideglass.audit.core

/** Reads the names and address answers out of a DNS message. Used to label connections. */
object Dns {
    fun questionName(message: ByteArray): String? {
        if (message.size < 12) return null
        return try {
            readName(message, 12).first.takeIf { it.isNotEmpty() }
        } catch (_: Exception) {
            null
        }
    }

    /** Host name to dotted address, for A and AAAA answers. */
    fun answers(message: ByteArray): List<Pair<String, String>> {
        if (message.size < 12) return emptyList()
        return try {
            var off = 12
            val questions = u16(message, 4)
            val answerCount = u16(message, 6)
            repeat(questions) {
                off = skipName(message, off)
                off += 4
            }
            val out = mutableListOf<Pair<String, String>>()
            repeat(answerCount) {
                if (off + 12 > message.size) return out
                val name = readName(message, off).first
                off = skipName(message, off)
                if (off + 10 > message.size) return out
                val type = u16(message, off)
                val len = u16(message, off + 8)
                val data = off + 10
                if (data + len > message.size) return out
                val ip = when (type) {
                    1 -> if (len == 4) (0 until 4).joinToString(".") { (message[data + it].toInt() and 0xff).toString() } else null
                    28 -> if (len == 16) ipv6(message.copyOfRange(data, data + 16)) else null
                    else -> null
                }
                if (ip != null && name.isNotEmpty()) out += name to ip
                off = data + len
            }
            out
        } catch (_: Exception) {
            emptyList()
        }
    }

    private fun ipv6(bytes: ByteArray): String =
        java.net.InetAddress.getByAddress(bytes).hostAddress ?: ""

    private fun readName(message: ByteArray, offset0: Int): Pair<String, Int> {
        val labels = mutableListOf<String>()
        var offset = offset0
        var jumped = false
        var end = offset0
        var guard = 0
        while (guard++ < 32) {
            if (offset >= message.size) break
            val len = message[offset].toInt() and 0xff
            when {
                len == 0 -> {
                    if (!jumped) end = offset + 1
                    break
                }
                len and 0xc0 == 0xc0 -> {
                    if (offset + 1 >= message.size) break
                    if (!jumped) end = offset + 2
                    offset = ((len and 0x3f) shl 8) or (message[offset + 1].toInt() and 0xff)
                    jumped = true
                }
                else -> {
                    offset++
                    if (offset + len > message.size) break
                    labels += message.copyOfRange(offset, offset + len).toString(Charsets.UTF_8)
                    offset += len
                    if (!jumped) end = offset
                }
            }
        }
        return labels.joinToString(".") to end
    }

    private fun skipName(message: ByteArray, offset: Int): Int = readName(message, offset).second

    private fun u16(b: ByteArray, o: Int) = ((b[o].toInt() and 0xff) shl 8) or (b[o + 1].toInt() and 0xff)
}
