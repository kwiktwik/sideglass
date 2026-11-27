package app.sideglass.audit

import java.io.BufferedReader
import java.io.BufferedWriter
import java.io.InputStreamReader
import java.io.OutputStreamWriter
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

/** One root shell for the audit. Magisk asks the user the first time. */
object RootShell {
    private val gate = Any()
    private var shell: Shell? = null

    fun exec(script: String, timeoutMs: Long = 20_000): String = synchronized(gate) {
        val current = shell ?: open().also { shell = it }
        try {
            current.run(script, timeoutMs)
        } catch (e: Exception) {
            current.close()
            shell = null
            throw e
        }
    }

    private fun open(): Shell {
        val process = ProcessBuilder("su", "-c", "sh").redirectErrorStream(true).start()
        return Shell(process)
    }

    private class Shell(private val process: Process) {
        private val stdin: BufferedWriter = BufferedWriter(OutputStreamWriter(process.outputStream))
        private val lines = LinkedBlockingQueue<String>()

        init {
            Thread({
                val reader = BufferedReader(InputStreamReader(process.inputStream))
                try {
                    while (true) {
                        val line = reader.readLine() ?: break
                        lines.put(line)
                    }
                } catch (_: Exception) {
                }
                lines.offer("")
            }, "sg-su").apply { isDaemon = true }.start()
        }

        fun run(script: String, timeoutMs: Long): String {
            if (!process.isAlive) error("root shell closed")
            val mark = "SG${System.nanoTime()}"
            stdin.write(script)
            if (!script.endsWith("\n")) stdin.write("\n")
            stdin.write("echo $mark $?\n")
            stdin.flush()
            val out = StringBuilder()
            val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMs)
            while (true) {
                val waitMs = TimeUnit.NANOSECONDS.toMillis(deadline - System.nanoTime()).coerceAtLeast(1)
                val line = lines.poll(waitMs, TimeUnit.MILLISECONDS) ?: error("root command timed out")
                if (line.startsWith(mark)) return out.toString()
                if (line.isEmpty() && !process.isAlive) error("root shell closed")
                out.append(line).append('\n')
            }
        }

        fun close() {
            try {
                stdin.close()
            } catch (_: Exception) {
            }
            process.destroy()
        }
    }
}
