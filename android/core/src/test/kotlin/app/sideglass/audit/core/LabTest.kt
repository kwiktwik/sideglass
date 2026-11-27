package app.sideglass.audit.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.net.InetSocketAddress

class LabTest {
    @get:Rule val tmp = TemporaryFolder()

    @Test fun urlIsTrimmedAndKeepsHttpsOnly() {
        assertEquals("https://lab.example.com", Lab.normalize("  https://lab.example.com/ "))
        assertEquals("https://lab.example.com/team", Lab.normalize("https://lab.example.com/team//"))
        assertEquals("http://localhost:7070", Lab.normalize("http://localhost:7070"))
        for (bad in listOf(
            "",
            "lab.example.com",
            "ftp://lab.example.com",
            "http://lab.example.com",
            "http://8.8.8.8",
            "http://192.168.1.20:8080",
            "http://172.20.0.5",
            "http://172.32.0.1",
            "http://192.169.0.1",
            "http://10.0.0.1.example.com",
            "http://10.0.2.2:7070",
            "http://[::1]:7070",
            "https://user:pw@lab.example.com",
            "https://lab.example.com/?x=1",
        )) {
            assertThrows(bad, IllegalArgumentException::class.java) { Lab.normalize(bad) }
        }
    }

    @Test fun emulatorHostOnlyOnAnEmulator() {
        assertFalse(Lab.emulator)
        val phone = assertThrows(IllegalArgumentException::class.java) { Lab.normalize("http://10.0.2.2:7070") }
        assertTrue(phone.message!!.contains("emulator"))
        assertTrue(Lab.problem(LabServer("http://10.0.2.2:7070", "tok"))!!.contains("emulator"))
        assertFalse(Lab.local("10.0.2.2"))
        Lab.emulator = true
        try {
            assertEquals("http://10.0.2.2:7070", Lab.normalize("http://10.0.2.2:7070"))
            assertTrue(Lab.local("10.0.2.2"))
            assertFalse(Lab.local("10.0.2.3"))
        } finally {
            Lab.emulator = false
        }
    }

    @Test fun localHosts() {
        assertTrue(Lab.local("127.0.0.1"))
        assertTrue(Lab.local("LOCALHOST"))
        // Not in network_security_config.xml, so refused here rather than failing at upload.
        assertFalse(Lab.local("[::1]"))
        assertFalse(Lab.local("10.0.2.2"))
        assertFalse(Lab.local("172.16.0.1"))
        assertFalse(Lab.local("192.168.1.2"))
        assertFalse(Lab.local("10.0.0.1"))
        assertFalse(Lab.local("lab.local"))
    }

    @Test fun requestUrlAndHeaders() {
        assertEquals(
            "https://lab.example.com/api/audits?name=audit%201%2B2.zip",
            Lab.uploadUrl("https://lab.example.com/", "audit 1+2.zip"),
        )
        val plain = Lab.headers(LabServer("https://lab.example.com", " tok "))
        assertEquals(listOf("Authorization" to "Bearer tok", "Content-Type" to "application/zip"), plain)
        val access = Lab.headers(LabServer("https://lab.example.com", "tok", "id.access", "secret"))
        assertEquals("id.access", access.first { it.first == "CF-Access-Client-Id" }.second)
        assertEquals("secret", access.first { it.first == "CF-Access-Client-Secret" }.second)
        assertFalse(LabServer("https://lab.example.com", "tok", "id", "secret").toString().contains("tok"))
    }

    @Test fun settingsProblems() {
        assertNull(Lab.problem(LabServer("https://lab.example.com", "tok")))
        assertEquals("Enter the lab token.", Lab.problem(LabServer("https://lab.example.com", " ")))
        assertTrue(Lab.problem(LabServer("https://lab.example.com", "tok", "id", ""))!!.contains("both"))
        assertTrue(Lab.problem(LabServer("http://lab.example.com", "tok"))!!.contains("https"))
    }

    @Test fun responseLinkJoinsLabUrl() {
        val upload = Lab.parseResponse("https://lab.example.com/", """{"id":"a1","url":"/audits/a1/"}""")
        assertEquals(LabUpload("a1", "https://lab.example.com/audits/a1/"), upload)
        assertEquals("https://lab.example.com/team/audits/a1/", Lab.link("https://lab.example.com/team", "audits/a1/"))
        // A root-absolute path replaces the lab URL's path.
        assertEquals("https://lab.example.com/audits/a1/", Lab.link("https://lab.example.com/team", "/audits/a1/"))
        assertEquals(
            LabUpload("a1", "https://lab.example.com/audits/a1/"),
            Lab.parseResponse("https://lab.example.com/team/", """{"id":"a1","url":"/audits/a1/"}"""),
        )
        assertEquals("http://127.0.0.1:7070/audits/a1/", Lab.link("http://127.0.0.1:7070", "/audits/a1/"))
        // A full URL is kept only on the lab itself.
        assertEquals("https://LAB.example.com:443/audits/a1/", Lab.link("https://lab.example.com/team", "https://LAB.example.com:443/audits/a1/"))
        for (other in listOf("https://evil.example.com/audits/a1/", "http://lab.example.com/audits/a1/", "https://lab.example.com:8443/a", "//evil.example.com/a")) {
            assertThrows(other, LabException::class.java) { Lab.link("https://lab.example.com", other) }
        }
        assertThrows(LabException::class.java) { Lab.parseResponse("https://lab.example.com", "<html>") }
        assertThrows(LabException::class.java) { Lab.parseResponse("https://lab.example.com", """{"id":"a1"}""") }
    }

    @Test fun errorMessages() {
        assertEquals("The lab answered 413: Too large", Lab.describe(413, "Too large\n", null))
        assertTrue(Lab.describe(403, "<!doctype html>…", null).contains("Access client ID"))
        assertTrue(Lab.describe(302, "", "https://team.cloudflareaccess.com/login").contains("cloudflareaccess.com"))
    }

    @Test fun uploadStreamsTheZip() {
        val zip = tmp.newFile("audit.zip").apply { writeBytes(ByteArray(200_000) { (it % 251).toByte() }) }
        var received = ByteArray(0)
        val seen = mutableMapOf<String, String?>()
        val server = com.sun.net.httpserver.HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/api/audits") { exchange ->
            received = exchange.requestBody.readBytes()
            seen["query"] = exchange.requestURI.rawQuery
            for (name in listOf("Authorization", "Content-Type", "CF-Access-Client-Id", "CF-Access-Client-Secret")) {
                seen[name] = exchange.requestHeaders.getFirst(name)
            }
            val ok = exchange.requestHeaders.getFirst("Authorization") == "Bearer good"
            val body = (if (ok) """{"id":"x9","url":"/audits/x9/"}""" else "Bad token").toByteArray()
            // 403, not 401: the desktop JDK hides a 401 body in streaming mode. Android's client does not.
            exchange.sendResponseHeaders(if (ok) 201 else 403, body.size.toLong())
            exchange.responseBody.use { it.write(body) }
        }
        server.start()
        try {
            val base = "http://127.0.0.1:${server.address.port}/"
            var last = 0L
            val upload = Lab.upload(LabServer(base, "good", "cid", "csecret"), zip, "audit-1.zip") { sent, _ -> last = sent }
            assertEquals("${base}audits/x9/", upload.link)
            assertEquals(zip.length(), last)
            assertTrue(zip.readBytes().contentEquals(received))
            assertEquals("name=audit-1.zip", seen["query"])
            assertEquals("application/zip", seen["Content-Type"])
            assertEquals("cid", seen["CF-Access-Client-Id"])
            assertEquals("csecret", seen["CF-Access-Client-Secret"])
            val error = assertThrows(LabException::class.java) { Lab.upload(LabServer(base, "bad"), zip, "audit-1.zip") }
            assertEquals("The lab answered 403: Bad token", error.message)
        } finally {
            server.stop(0)
        }
    }
}
