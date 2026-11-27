package app.sideglass.audit.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.security.SecureRandom
import java.security.cert.X509Certificate
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SNIHostName
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocket
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager
import java.security.KeyStore

class CoreTest {
    @Test fun jsonRoundTrip() {
        val value = Json.obj(
            "name" to Json.str("a\"b"),
            "n" to Json.int(3),
            "ok" to Json.bool(true),
            "z" to Json.Nil,
            "list" to Json.arr(listOf(Json.str("x\n"))),
        )
        val parsed = Json.parse(value.render())
        assertEquals(value.render(), parsed.render())
        assertEquals("{\n  \"name\": \"a\\\"b\"\n}", Json.obj("name" to Json.str("a\"b")).render(pretty = true))
    }

    @Test fun packetChecksumRoundTrip() {
        val src = byteArrayOf(10, 7, 0, 2)
        val dst = byteArrayOf(10, 9, 9, 9)
        val packet = Packets.tcp4(src, dst, 40000, 80, 100, 0, Packets.SYN, options = Packets.mssOption())
        val parsed = Packets.parse(packet)
        assertNotNull(parsed)
        assertEquals(40000, parsed!!.tcp!!.srcPort)
        assertEquals(80, parsed.tcp!!.dstPort)
        assertEquals(100, parsed.tcp!!.seq)
        assertEquals(Packets.SYN, parsed.tcp!!.flags)
        assertTrue(parsed.tcp!!.payload.isEmpty())
        val again = Packets.parse(Packets.tcp4(src, dst, 1, 2, 5, 9, Packets.ACK or Packets.PSH, "hi".toByteArray()))
        assertEquals("hi", again!!.tcp!!.payload.toString(Charsets.UTF_8))
        assertEquals(5, again.tcp!!.seq)
        assertEquals(9, again.tcp!!.ack)
    }

    @Test fun sniFromClientHello() {
        val name = "api.example.com"
        val hello = clientHello(name)
        assertEquals(TlsHello.Sni.Found(name), TlsHello.parse(hello))
        assertTrue(TlsHello.parse(hello.copyOf(10)) is TlsHello.Sni.NeedMore)
        assertTrue(TlsHello.parse(byteArrayOf(0)) is TlsHello.Sni.Absent)
    }

    @Test fun dnsNameAndAnswer() {
        val message = byteArrayOf(
            0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0, 0,
            3, 'a'.code.toByte(), 'p'.code.toByte(), 'i'.code.toByte(),
            7, 'e'.code.toByte(), 'x'.code.toByte(), 'a'.code.toByte(), 'm'.code.toByte(), 'p'.code.toByte(), 'l'.code.toByte(), 'e'.code.toByte(),
            3, 'c'.code.toByte(), 'o'.code.toByte(), 'm'.code.toByte(), 0,
            0, 1, 0, 1,
            0xc0.toByte(), 0x0c, 0, 1, 0, 1, 0, 0, 0, 5, 0, 4, 10, 9, 9, 9,
        )
        assertEquals("api.example.com", Dns.questionName(message))
        assertEquals(listOf("api.example.com" to "10.9.9.9"), Dns.answers(message))
    }

    @Test fun subjectHashMatchesOpenSsl() {
        val ca = CertificateAuthority.generate()
        val file = File.createTempFile("sideglass-ca", ".pem")
        file.writeText(ca.certificatePem)
        val process = ProcessBuilder("openssl", "x509", "-in", file.absolutePath, "-subject_hash_old", "-noout")
            .redirectErrorStream(true)
            .start()
        val out = process.inputStream.readBytes().toString(Charsets.UTF_8).trim()
        process.waitFor()
        file.delete()
        assertEquals(out, ca.subjectHash)
        assertTrue(ca.androidFileName.endsWith(".0"))
        ca.leaf("api.test").chain[0].verify(ca.certificate.publicKey)
    }

    @Test fun procNetUid() {
        val line = " 0: 0200070A:1F90 0909090A:0050 01 00000000:00000000 00:00000000 00000000 10123 0 999 1 0000000000000000 100 0 0 10 0"
        assertEquals(10123, ProcNet.findUid(line, "10.7.0.2", 8080, "10.9.9.9", 80))
        assertEquals("10.7.0.2", ProcNet.decodeIp("0200070A"))
    }

    @Test fun preludeRoundTrip() {
        val value = Prelude(true, "api.test", 443, "10.7.0.2", 40000, "1.2.3.4")
        val back = Prelude.read(value.encode().inputStream())
        assertEquals(value, back)
    }

    @Test fun chunkedBodyIsDecoded() {
        val upstream = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))
        val proxy = MitmProxy(CertificateAuthority.generate())
        val port = proxy.start()
        Thread({
            val socket = upstream.accept()
            val request = readUntil(socket.getInputStream(), "\r\n\r\n".toByteArray())
            assertTrue(request.toString(Charsets.ISO_8859_1).contains("POST /v1/items"))
            val body = "hello"
            val response = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n5\r\nhello\r\n0\r\n\r\n"
            socket.getOutputStream().write(response.toByteArray())
            socket.close()
        }, "upstream").apply { isDaemon = true }.start()
        val client = Socket("127.0.0.1", port)
        val prelude = Prelude(false, "127.0.0.1", upstream.localPort, "10.7.0.2", 40000, "10.9.9.9")
        client.getOutputStream().write(prelude.encode())
        client.getOutputStream().write("POST /v1/items HTTP/1.1\r\nHost: api.test\r\nContent-Length: 3\r\nConnection: close\r\n\r\nhey".toByteArray())
        client.getOutputStream().flush()
        val response = client.getInputStream().readBytes().toString(Charsets.ISO_8859_1)
        assertTrue(response.contains("hello"))
        val call = proxy.calls.single()
        assertEquals(200, call.status)
        assertEquals("hello", call.responseBody.toString(Charsets.UTF_8))
        assertEquals("hey", call.requestBody.toString(Charsets.UTF_8))
        // The URL keeps the port the call went to, not the Host header's default.
        assertEquals("http://api.test:${upstream.localPort}/v1/items", call.url)
        assertTrue(Har.write(listOf(call)).contains("\"status\": 200"))
        client.close()
        proxy.close()
        upstream.close()
    }

    @Test fun tlsProxyDecrypts() {
        val ca = CertificateAuthority.generate()
        val server = httpsServer(ca)
        val proxy = MitmProxy(ca)
        proxy.upstream = { _, _, tls ->
            assertTrue(tls)
            trust(ca).socketFactory.createSocket().let { it as SSLSocket }.apply {
                val params = sslParameters
                params.serverNames = listOf(SNIHostName("api.test"))
                sslParameters = params
                connect(java.net.InetSocketAddress("127.0.0.1", server.address.port), 5000)
                startHandshake()
            }
        }
        val port = proxy.start()
        val raw = Socket("127.0.0.1", port)
        Prelude(true, "api.test", 443, "10.7.0.2", 40000, "10.1.1.1").write(raw.getOutputStream())
        val ssl = trust(ca).socketFactory.createSocket(raw, "api.test", 443, true) as SSLSocket
        val params = ssl.sslParameters
        params.endpointIdentificationAlgorithm = "HTTPS"
        ssl.sslParameters = params
        ssl.startHandshake()
        ssl.getOutputStream().write("GET /v1/items HTTP/1.1\r\nHost: api.test\r\nConnection: close\r\n\r\n".toByteArray())
        ssl.getOutputStream().flush()
        val body = ssl.getInputStream().readBytes().toString(Charsets.ISO_8859_1)
        assertTrue(body, body.contains("200") && body.contains("{\"ok\":true}"))
        val call = proxy.calls.single()
        assertEquals("GET", call.method)
        assertEquals("https://api.test/v1/items", call.url)
        assertEquals(200, call.status)
        assertEquals("{\"ok\":true}", call.responseBody.toString(Charsets.UTF_8))
        ssl.close()
        proxy.close()
        server.stop(0)
    }

    @Test fun natRelaysHttp() {
        val upstream = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))
        Thread({
            val socket = upstream.accept()
            readUntil(socket.getInputStream(), "\r\n\r\n".toByteArray())
            socket.getOutputStream().write("HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\nokay".toByteArray())
            socket.close()
        }, "nat-upstream").apply { isDaemon = true }.start()
        val proxy = MitmProxy(CertificateAuthority.generate())
        val proxyPort = proxy.start()
        val seen = java.util.Collections.synchronizedList(mutableListOf<ByteArray>())
        val relay = NatRelay(
            proxyPort = proxyPort,
            plainPorts = setOf(upstream.localPort),
            send = { seen.add(it.copyOf()) },
        )
        relay.note("10.9.9.9", "127.0.0.1")
        val src = byteArrayOf(10, 7, 0, 2)
        val dst = byteArrayOf(10, 9, 9, 9)
        val clientSeq = 1000
        relay.onPacket(Packets.tcp4(src, dst, 40000, upstream.localPort, clientSeq, 0, Packets.SYN))
        val synAck = waitFor(seen) { Packets.parse(it)?.tcp?.flags == Packets.SYN or Packets.ACK }
        val parsed = Packets.parse(synAck)!!.tcp!!
        assertEquals(clientSeq + 1, parsed.ack)
        relay.onPacket(Packets.tcp4(src, dst, 40000, upstream.localPort, clientSeq + 1, parsed.seq + 1, Packets.ACK))
        val request = "GET /v1/items HTTP/1.1\r\nHost: api.test\r\nConnection: close\r\n\r\n".toByteArray()
        relay.onPacket(Packets.tcp4(src, dst, 40000, upstream.localPort, clientSeq + 1, parsed.seq + 1, Packets.ACK or Packets.PSH, request))
        val data = waitFor(seen) { Packets.parse(it)?.tcp?.payload?.toString(Charsets.UTF_8)?.contains("okay") == true }
        assertTrue(Packets.parse(data)!!.tcp!!.payload.toString(Charsets.UTF_8).contains("okay"))
        val call = waitForCall(proxy)
        assertEquals(200, call.status)
        assertEquals("http://api.test:${upstream.localPort}/v1/items", call.url)
        relay.close()
        proxy.close()
        upstream.close()
    }

    @Test fun urlKeepsPortAndIpv6Host() {
        assertEquals("api.test", Http.hostOf(listOf("Host" to "api.test:8080"), "x"))
        assertEquals("2001:db8::1", Http.hostOf(listOf("Host" to "[2001:db8::1]:8080"), "x"))
        assertEquals("2001:db8::1", Http.hostOf(listOf("host" to "[2001:db8::1]"), "x"))
        assertEquals("fallback", Http.hostOf(emptyList(), "fallback"))
        assertEquals("http://api.test", Http.origin(false, "api.test", 80))
        assertEquals("http://api.test:8080", Http.origin(false, "api.test", 8080))
        assertEquals("https://api.test", Http.origin(true, "api.test", 443))
        assertEquals("https://api.test:8443", Http.origin(true, "api.test", 8443))
        assertEquals("http://[2001:db8::1]:8000", Http.origin(false, "2001:db8::1", 8000))
    }

    @Test fun proxiedCallOnPort80OmitsPort() {
        val upstream = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))
        Thread({
            val socket = upstream.accept()
            readUntil(socket.getInputStream(), "\r\n\r\n".toByteArray())
            socket.getOutputStream().write("HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n".toByteArray())
            socket.close()
        }, "upstream80").apply { isDaemon = true }.start()
        val proxy = MitmProxy(CertificateAuthority.generate())
        proxy.upstream = { _, port, _ ->
            assertEquals(80, port)
            Socket("127.0.0.1", upstream.localPort)
        }
        val client = Socket("127.0.0.1", proxy.start())
        Prelude(false, "10.9.9.9", 80, "10.7.0.2", 40001, "10.9.9.9").write(client.getOutputStream())
        client.getOutputStream().write("GET /a?b=1 HTTP/1.1\r\nHost: api.test\r\nConnection: close\r\n\r\n".toByteArray())
        client.getOutputStream().flush()
        client.getInputStream().readBytes()
        assertEquals("http://api.test/a?b=1", waitForCall(proxy).url)
        client.close()
        proxy.close()
        upstream.close()
    }

    @Test fun gzipBodyIsStoredDecodedWithoutItsEncodingHeader() {
        val plain = "{\"ok\":true,\"pad\":\"" + "x".repeat(200) + "\"}"
        val wire = java.io.ByteArrayOutputStream().also { out ->
            java.util.zip.GZIPOutputStream(out).use { it.write(plain.toByteArray()) }
        }.toByteArray()
        val headers = listOf("Content-Type" to "application/json", "Content-Encoding" to "gzip")
        val decoded = Bodies.decode(headers, wire, truncated = false)
        assertEquals(plain, decoded.bytes.toString(Charsets.UTF_8))
        assertEquals("gzip", decoded.decodedFrom)
        assertTrue(decoded.headers.none { it.first.equals("content-encoding", true) })
        val deflated = java.io.ByteArrayOutputStream().also { out ->
            java.util.zip.DeflaterOutputStream(out).use { it.write(plain.toByteArray()) }
        }.toByteArray()
        assertEquals(plain, Bodies.decode(listOf("Content-Encoding" to "deflate"), deflated, false).bytes.toString(Charsets.UTF_8))
        // Truncated or brotli bodies stay as they were, header included.
        val kept = Bodies.decode(headers, wire, truncated = true)
        assertTrue(kept.bytes.contentEquals(wire))
        assertEquals(null, kept.decodedFrom)
        assertEquals(2, kept.headers.size)
        assertEquals(null, Bodies.decode(listOf("Content-Encoding" to "br"), wire, false).decodedFrom)

        val call = CapturedCall(
            startedAt = 1, durationMs = 1, method = "GET", url = "http://api.test/", status = 200, statusText = "OK",
            httpVersion = "HTTP/1.1", requestHeaders = emptyList(), responseHeaders = decoded.headers,
            requestBody = ByteArray(0), responseBody = decoded.bytes, requestBodySize = 0, responseBodySize = wire.size,
            requestTruncated = false, responseTruncated = false, app = null, error = null, responseEncoding = "gzip",
        )
        assertEquals("gzip", CapturedCall.fromJson(Json.parse(call.toJson().render())).responseEncoding)
        val har = Json.parse(Har.write(listOf(call))) as Json.Obj
        fun Json.Obj.f(name: String) = fields.first { it.first == name }.second
        val response = (((har.f("log") as Json.Obj).f("entries") as Json.Arr).items.single() as Json.Obj).f("response") as Json.Obj
        assertEquals(plain.length.toString(), ((response.f("content") as Json.Obj).f("size") as Json.Num).raw)
        assertEquals(wire.size.toString(), (response.f("bodySize") as Json.Num).raw)
    }

    @Test fun relayedTlsConnectionIsLoggedOnceWithItsSni() {
        val server = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))
        Thread({
            runCatching {
                val socket = server.accept()
                socket.getInputStream().read(ByteArray(4096))
                Thread.sleep(2_000)
                socket.close()
            }
        }, "tls-upstream").apply { isDaemon = true }.start()
        val seen = java.util.Collections.synchronizedList(mutableListOf<ByteArray>())
        val logged = java.util.Collections.synchronizedList(mutableListOf<CapturedConnect>())
        val relay = NatRelay(proxyPort = 1, send = { seen.add(it.copyOf()) })
        relay.connector = { _, _ -> Socket("127.0.0.1", server.localPort) }
        relay.onConnect = { logged.add(it) }
        val src = byteArrayOf(10, 7, 0, 2)
        val dst = byteArrayOf(10, 9, 9, 8)
        relay.onPacket(Packets.tcp4(src, dst, 40002, 443, 5000, 0, Packets.SYN))
        val synAck = Packets.parse(waitFor(seen) { Packets.parse(it)?.tcp?.flags == Packets.SYN or Packets.ACK })!!.tcp!!
        relay.onPacket(Packets.tcp4(src, dst, 40002, 443, 5001, synAck.seq + 1, Packets.ACK))
        relay.onPacket(Packets.tcp4(src, dst, 40002, 443, 5001, synAck.seq + 1, Packets.ACK or Packets.PSH, clientHello("api.test")))
        val deadline = System.currentTimeMillis() + 5_000
        while (logged.isEmpty() && System.currentTimeMillis() < deadline) Thread.sleep(20)
        Thread.sleep(200)
        relay.close()
        server.close()
        assertEquals(1, logged.size)
        assertEquals("api.test", logged.single().host)
        assertTrue(logged.single().tls)
    }

    private fun waitFor(packets: List<ByteArray>, pred: (ByteArray) -> Boolean): ByteArray {
        val deadline = System.currentTimeMillis() + 8_000
        while (System.currentTimeMillis() < deadline) {
            val hit = synchronized(packets) { packets.firstOrNull(pred) }
            if (hit != null) return hit
            Thread.sleep(20)
        }
        error("timed out waiting for a packet among ${packets.size}")
    }

    private fun waitForCall(proxy: MitmProxy): CapturedCall {
        val deadline = System.currentTimeMillis() + 8_000
        while (System.currentTimeMillis() < deadline) {
            val call = proxy.calls.firstOrNull()
            if (call != null) return call
            Thread.sleep(20)
        }
        error("timed out waiting for a captured call: ${proxy.calls}")
    }

    private fun readUntil(input: java.io.InputStream, marker: ByteArray): ByteArray {
        val out = java.io.ByteArrayOutputStream()
        val deadline = System.currentTimeMillis() + 5_000
        while (System.currentTimeMillis() < deadline) {
            if (input.available() == 0) {
                Thread.sleep(10)
                continue
            }
            val b = input.read()
            if (b < 0) break
            out.write(b)
            val all = out.toByteArray()
            if (all.size >= marker.size && all.copyOfRange(all.size - marker.size, all.size).contentEquals(marker)) return all
        }
        return out.toByteArray()
    }

    private fun clientHello(host: String): ByteArray {
        val name = host.toByteArray()
        val sni = ByteArray(2 + 1 + 2 + name.size)
        val listLen = 1 + 2 + name.size
        sni[0] = (listLen shr 8).toByte()
        sni[1] = listLen.toByte()
        sni[2] = 0
        sni[3] = (name.size shr 8).toByte()
        sni[4] = name.size.toByte()
        name.copyInto(sni, 5)
        val ext = ByteArray(4 + sni.size)
        ext[2] = (sni.size shr 8).toByte()
        ext[3] = sni.size.toByte()
        sni.copyInto(ext, 4)
        val body = java.io.ByteArrayOutputStream()
        body.write(byteArrayOf(3, 3))
        body.write(ByteArray(32))
        body.write(0)
        body.write(byteArrayOf(0, 2, 0, 0x2f))
        body.write(byteArrayOf(1, 0))
        body.write((ext.size shr 8) and 0xff)
        body.write(ext.size and 0xff)
        body.write(ext)
        val hello = body.toByteArray()
        val handshake = ByteArray(4 + hello.size)
        handshake[0] = 1
        handshake[1] = (hello.size shr 16).toByte()
        handshake[2] = (hello.size shr 8).toByte()
        handshake[3] = hello.size.toByte()
        hello.copyInto(handshake, 4)
        val record = ByteArray(5 + handshake.size)
        record[0] = 22
        record[1] = 3
        record[2] = 1
        record[3] = (handshake.size shr 8).toByte()
        record[4] = handshake.size.toByte()
        handshake.copyInto(record, 5)
        return record
    }

    private fun httpsServer(ca: CertificateAuthority): com.sun.net.httpserver.HttpsServer {
        val leaf = ca.leaf("api.test")
        val context = SSLContext.getInstance("TLS")
        context.init(arrayOf(leaf.keyManager), null, SecureRandom())
        val server = com.sun.net.httpserver.HttpsServer.create(java.net.InetSocketAddress("127.0.0.1", 0), 0)
        server.httpsConfigurator = com.sun.net.httpserver.HttpsConfigurator(context)
        server.createContext("/v1/items") { exchange ->
            val bytes = "{\"ok\":true}".toByteArray()
            exchange.sendResponseHeaders(200, bytes.size.toLong())
            exchange.responseBody.write(bytes)
            exchange.responseBody.close()
        }
        server.start()
        return server
    }

    private fun trust(ca: CertificateAuthority): SSLContext {
        val store = KeyStore.getInstance(KeyStore.getDefaultType())
        store.load(null, null)
        store.setCertificateEntry("ca", ca.certificate)
        val sun = java.security.Security.getProvider("SunJSSE")
        val factory = if (sun != null) TrustManagerFactory.getInstance("PKIX", sun) else TrustManagerFactory.getInstance("PKIX")
        factory.init(store)
        val context = SSLContext.getInstance("TLS")
        context.init(null, factory.trustManagers, SecureRandom())
        return context
    }

    @Suppress("unused")
    private fun ignore(cert: X509Certificate) {
        HttpsURLConnection.setDefaultHostnameVerifier { _, _ -> true }
    }
}
