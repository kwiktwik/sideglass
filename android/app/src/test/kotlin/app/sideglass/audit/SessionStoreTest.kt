package app.sideglass.audit

import app.sideglass.audit.core.CapturedConnect
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class SessionStoreTest {
    @get:Rule val tmp = TemporaryFolder()

    private fun connect(id: String, at: Long, host: String) =
        CapturedConnect(id = id, startedAt = at, host = host, ip = "1.2.3.4", port = 443, protocol = "tcp", tls = true, app = null, error = null)

    @Test fun duplicateConnectLinesBecomeOneRow() {
        val store = SessionStore(tmp.newFolder("sessions"))
        store.create("s1", false, 100)
        // What an audit saved by the first build holds: the SYN row, then the same flow with its SNI.
        store.append("s1", connect("a", 200, "1.2.3.4").toJson())
        store.append("s1", connect("b", 210, "other.test").toJson())
        store.append("s1", connect("a", 200, "api.test").toJson())
        // Same 4-tuple reused later in the audit: a different connection.
        store.append("s1", connect("a", 900, "late.test").toJson())
        val rows = store.loadRows("s1")
        assertEquals(listOf("a@200", "b@210", "a@900"), rows.map { it.key })
        assertEquals("api.test", (rows[0] as Row.Connect).connect.host)
        assertEquals(rows.size, rows.map { it.key }.toSet().size)
    }

    @Test fun metaKeepsSessionStart() {
        val store = SessionStore(tmp.newFolder("sessions"))
        store.create("s2", true, 1234)
        assertEquals(1234L, store.meta("s2")?.startedAt)
        assertEquals(listOf("s2"), store.unfinished().map { it.id })
        store.finish("s2", 5000, video = false)
        assertEquals(emptyList<String>(), store.unfinished().map { it.id })
        assertEquals(1234L, store.meta("s2")?.startedAt)
    }

    @Test fun uploadZipDoesNotTouchTheExportedOne() {
        val store = SessionStore(tmp.newFolder("sessions"))
        store.create("s3", false, 100)
        store.append("s3", connect("a", 200, "api.test").toJson())
        val shared = store.zip("s3")
        val before = shared.readBytes()
        store.append("s3", connect("b", 300, "more.test").toJson())
        val upload = store.zip("s3", "upload.zip")
        assertNotEquals(shared, upload)
        assertArrayEquals(before, shared.readBytes())
    }

    @Test fun liveListReplacesByKey() {
        val live = LiveState()
        live.upsert(Row.Connect(connect("a", 1, "x")))
        live.upsert(Row.Connect(connect("a", 1, "api.test")))
        assertEquals(1, live.rows.value.size)
        assertEquals("api.test", (live.rows.value.single() as Row.Connect).connect.host)
    }

}
