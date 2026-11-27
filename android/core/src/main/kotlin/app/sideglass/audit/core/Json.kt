package app.sideglass.audit.core

/** A small JSON writer and parser. Enough for HAR, session files, and pretty-printed bodies. */
sealed class Json {
    abstract fun render(pretty: Boolean = false, indent: Int = 0): String

    data class Str(val value: String) : Json() {
        override fun render(pretty: Boolean, indent: Int) = quote(value)
    }

    data class Num(val raw: String) : Json() {
        override fun render(pretty: Boolean, indent: Int) = raw
    }

    data class Bool(val value: Boolean) : Json() {
        override fun render(pretty: Boolean, indent: Int) = if (value) "true" else "false"
    }

    data object Nil : Json() {
        override fun render(pretty: Boolean, indent: Int) = "null"
    }

    data class Arr(val items: List<Json>) : Json() {
        override fun render(pretty: Boolean, indent: Int): String {
            if (items.isEmpty()) return "[]"
            if (!pretty) return items.joinToString(",", "[", "]") { it.render(false) }
            val pad = "  ".repeat(indent + 1)
            val body = items.joinToString(",\n") { pad + it.render(true, indent + 1) }
            return "[\n$body\n${"  ".repeat(indent)}]"
        }
    }

    data class Obj(val fields: List<Pair<String, Json>>) : Json() {
        override fun render(pretty: Boolean, indent: Int): String {
            if (fields.isEmpty()) return "{}"
            if (!pretty) {
                return fields.joinToString(",", "{", "}") { (k, v) -> "${quote(k)}:${v.render(false)}" }
            }
            val pad = "  ".repeat(indent + 1)
            val body = fields.joinToString(",\n") { (k, v) -> "$pad${quote(k)}: ${v.render(true, indent + 1)}" }
            return "{\n$body\n${"  ".repeat(indent)}}"
        }
    }

    companion object {
        fun str(value: String) = Str(value)
        fun int(value: Long) = Num(value.toString())
        fun bool(value: Boolean) = Bool(value)
        fun arr(items: List<Json>) = Arr(items)
        fun obj(vararg fields: Pair<String, Json>) = Obj(fields.toList())

        fun parse(text: String): Json = Parser(text).parseValue()

        internal fun quote(value: String): String {
            val out = StringBuilder(value.length + 2)
            out.append('"')
            for (ch in value) {
                when (ch) {
                    '"' -> out.append("\\\"")
                    '\\' -> out.append("\\\\")
                    '\b' -> out.append("\\b")
                    '\u000C' -> out.append("\\f")
                    '\n' -> out.append("\\n")
                    '\r' -> out.append("\\r")
                    '\t' -> out.append("\\t")
                    else -> if (ch.code < 0x20) out.append("\\u%04x".format(ch.code)) else out.append(ch)
                }
            }
            out.append('"')
            return out.toString()
        }
    }
}

private class Parser(private val text: String) {
    private var i = 0

    fun parseValue(): Json {
        skip()
        val value = next()
        skip()
        if (i != text.length) fail("trailing input")
        return value
    }

    private fun next(): Json {
        skip()
        if (i >= text.length) fail("unexpected end")
        return when (val c = text[i]) {
            '{' -> objectValue()
            '[' -> arrayValue()
            '"' -> Json.Str(string())
            't' -> literal("true", Json.Bool(true))
            'f' -> literal("false", Json.Bool(false))
            'n' -> literal("null", Json.Nil)
            '-', in '0'..'9' -> number()
            else -> fail("unexpected '$c'")
        }
    }

    private fun objectValue(): Json.Obj {
        expect('{')
        val fields = mutableListOf<Pair<String, Json>>()
        skip()
        if (peek('}')) {
            i++
            return Json.Obj(fields)
        }
        while (true) {
            skip()
            val key = string()
            skip()
            expect(':')
            fields += key to next()
            skip()
            when {
                peek(',') -> i++
                peek('}') -> {
                    i++
                    return Json.Obj(fields)
                }
                else -> fail("expected ',' or '}'")
            }
        }
    }

    private fun arrayValue(): Json.Arr {
        expect('[')
        val items = mutableListOf<Json>()
        skip()
        if (peek(']')) {
            i++
            return Json.Arr(items)
        }
        while (true) {
            items += next()
            skip()
            when {
                peek(',') -> i++
                peek(']') -> {
                    i++
                    return Json.Arr(items)
                }
                else -> fail("expected ',' or ']'")
            }
        }
    }

    private fun string(): String {
        expect('"')
        val out = StringBuilder()
        while (i < text.length) {
            when (val c = text[i++]) {
                '"' -> return out.toString()
                '\\' -> {
                    if (i >= text.length) fail("bad escape")
                    when (val e = text[i++]) {
                        '"', '\\', '/' -> out.append(e)
                        'b' -> out.append('\b')
                        'f' -> out.append('\u000C')
                        'n' -> out.append('\n')
                        'r' -> out.append('\r')
                        't' -> out.append('\t')
                        'u' -> {
                            if (i + 4 > text.length) fail("bad unicode escape")
                            val hex = text.substring(i, i + 4)
                            out.append(hex.toInt(16).toChar())
                            i += 4
                        }
                        else -> fail("bad escape")
                    }
                }
                else -> out.append(c)
            }
        }
        fail("unterminated string")
    }

    private fun number(): Json.Num {
        val start = i
        if (peek('-')) i++
        if (i >= text.length || !text[i].isDigit()) fail("bad number")
        if (text[i] == '0') i++ else while (i < text.length && text[i].isDigit()) i++
        if (i < text.length && text[i] == '.') {
            i++
            if (i >= text.length || !text[i].isDigit()) fail("bad number")
            while (i < text.length && text[i].isDigit()) i++
        }
        if (i < text.length && (text[i] == 'e' || text[i] == 'E')) {
            i++
            if (i < text.length && (text[i] == '+' || text[i] == '-')) i++
            if (i >= text.length || !text[i].isDigit()) fail("bad number")
            while (i < text.length && text[i].isDigit()) i++
        }
        return Json.Num(text.substring(start, i))
    }

    private fun literal(word: String, value: Json): Json {
        if (!text.startsWith(word, i)) fail("expected $word")
        i += word.length
        return value
    }

    private fun expect(c: Char) {
        if (i >= text.length || text[i] != c) fail("expected '$c'")
        i++
    }

    private fun peek(c: Char) = i < text.length && text[i] == c

    private fun skip() {
        while (i < text.length && text[i].isWhitespace()) i++
    }

    private fun fail(message: String): Nothing {
        throw IllegalArgumentException("$message at $i")
    }
}
