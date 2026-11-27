package app.sideglass.audit.core

/**
 * `/proc/net/tcp` on a rooted phone. Android hides other apps' rows from a normal app,
 * so this is only useful when read as root. The address columns are little-endian hex.
 */
object ProcNet {
    data class Row(val srcIp: String, val srcPort: Int, val dstIp: String, val dstPort: Int, val uid: Int)

    fun parse(text: String): List<Row> = text.lineSequence().mapNotNull { line ->
        val parts = line.trim().split(Regex("\\s+"))
        if (parts.size < 8 || !parts[0].endsWith(":")) return@mapNotNull null
        val local = parts[1].split(':')
        val remote = parts[2].split(':')
        if (local.size != 2 || remote.size != 2) return@mapNotNull null
        val uid = parts[7].toIntOrNull() ?: return@mapNotNull null
        Row(
            srcIp = decodeIp(local[0]) ?: return@mapNotNull null,
            srcPort = local[1].toIntOrNull(16) ?: return@mapNotNull null,
            dstIp = decodeIp(remote[0]) ?: return@mapNotNull null,
            dstPort = remote[1].toIntOrNull(16) ?: return@mapNotNull null,
            uid = uid,
        )
    }.toList()

    fun findUid(text: String, srcIp: String, srcPort: Int, dstIp: String, dstPort: Int): Int? =
        parse(text).firstOrNull { it.srcPort == srcPort && it.dstPort == dstPort && sameIp(it.srcIp, srcIp) && sameIp(it.dstIp, dstIp) }?.uid

    private fun sameIp(a: String, b: String): Boolean = a.equals(b, ignoreCase = true)

    /** 8 hex chars is IPv4. 32 hex chars is IPv6, four little-endian words. */
    fun decodeIp(hex: String): String? = when (hex.length) {
        8 -> {
            val v = hex.toLongOrNull(16) ?: return null
            "${v and 0xff}.${(v shr 8) and 0xff}.${(v shr 16) and 0xff}.${(v shr 24) and 0xff}"
        }
        32 -> {
            val bytes = ByteArray(16)
            for (word in 0 until 4) {
                val part = hex.substring(word * 8, word * 8 + 8).toLongOrNull(16) ?: return null
                for (b in 0 until 4) bytes[word * 4 + b] = ((part shr (8 * b)) and 0xff).toByte()
            }
            java.net.InetAddress.getByAddress(bytes).hostAddress
        }
        else -> null
    }
}
