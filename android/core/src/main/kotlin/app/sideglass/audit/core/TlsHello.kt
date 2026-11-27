package app.sideglass.audit.core

/** Pulls the server name out of a TLS ClientHello, without decrypting anything. */
object TlsHello {
    sealed interface Sni {
        data object NeedMore : Sni
        data object Absent : Sni
        data class Found(val name: String) : Sni
    }

    fun parse(bytes: ByteArray): Sni {
        if (bytes.isEmpty()) return Sni.NeedMore
        if ((bytes[0].toInt() and 0xff) != 22) return Sni.Absent
        if (bytes.size < 5) return Sni.NeedMore
        val recordLen = u16(bytes, 3)
        if (bytes.size < 5 + recordLen) return Sni.NeedMore
        val hs = 5
        if ((bytes[hs].toInt() and 0xff) != 1) return Sni.Absent
        if (hs + 4 > bytes.size) return Sni.NeedMore
        val helloLen = u24(bytes, hs + 1)
        val hello = hs + 4
        if (hello + helloLen > bytes.size) return Sni.NeedMore
        // version(2) + random(32)
        var p = hello + 34
        if (p >= hello + helloLen) return Sni.Absent
        val sessionLen = bytes[p].toInt() and 0xff
        p += 1 + sessionLen
        if (p + 2 > hello + helloLen) return Sni.Absent
        val cipherLen = u16(bytes, p)
        p += 2 + cipherLen
        if (p + 1 > hello + helloLen) return Sni.Absent
        val compLen = bytes[p].toInt() and 0xff
        p += 1 + compLen
        if (p == hello + helloLen) return Sni.Absent
        if (p + 2 > hello + helloLen) return Sni.Absent
        val extLen = u16(bytes, p)
        p += 2
        val extEnd = (p + extLen).coerceAtMost(hello + helloLen)
        while (p + 4 <= extEnd) {
            val type = u16(bytes, p)
            val len = u16(bytes, p + 2)
            val data = p + 4
            if (data + len > extEnd) return Sni.NeedMore
            if (type == 0 && len >= 5) {
                val nameLen = u16(bytes, data + 3)
                val nameAt = data + 5
                if (nameAt + nameLen <= data + len) {
                    val name = bytes.copyOfRange(nameAt, nameAt + nameLen).toString(Charsets.UTF_8)
                    if (name.isNotEmpty()) return Sni.Found(name)
                }
            }
            p = data + len
        }
        return Sni.Absent
    }

    private fun u16(b: ByteArray, o: Int) = ((b[o].toInt() and 0xff) shl 8) or (b[o + 1].toInt() and 0xff)
    private fun u24(b: ByteArray, o: Int) =
        ((b[o].toInt() and 0xff) shl 16) or ((b[o + 1].toInt() and 0xff) shl 8) or (b[o + 2].toInt() and 0xff)
}
