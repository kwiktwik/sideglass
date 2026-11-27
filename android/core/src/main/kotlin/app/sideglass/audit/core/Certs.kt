package app.sideglass.audit.core

import org.bouncycastle.asn1.x500.X500Name
import org.bouncycastle.asn1.x509.BasicConstraints
import org.bouncycastle.asn1.x509.ExtendedKeyUsage
import org.bouncycastle.asn1.x509.Extension
import org.bouncycastle.asn1.x509.GeneralName
import org.bouncycastle.asn1.x509.GeneralNames
import org.bouncycastle.asn1.x509.KeyPurposeId
import org.bouncycastle.asn1.x509.KeyUsage
import org.bouncycastle.cert.jcajce.JcaX509CertificateConverter
import org.bouncycastle.cert.jcajce.JcaX509ExtensionUtils
import org.bouncycastle.cert.jcajce.JcaX509v3CertificateBuilder
import org.bouncycastle.jce.provider.BouncyCastleProvider
import org.bouncycastle.operator.jcajce.JcaContentSignerBuilder
import java.math.BigInteger
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.MessageDigest
import java.security.PrivateKey
import java.security.SecureRandom
import java.security.Security
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.security.spec.PKCS8EncodedKeySpec
import java.util.Base64
import java.util.Date
import java.util.concurrent.ConcurrentHashMap
import javax.net.ssl.X509ExtendedKeyManager
import javax.net.ssl.SSLEngine
import java.net.Socket
import java.security.Principal

/**
 * The audit CA. A rooted phone installs [androidFileName] as a system certificate.
 * The hash matches OpenSSL `subject_hash_old`, which is the file name Android expects.
 */
class CertificateAuthority private constructor(
    val privateKey: PrivateKey,
    val certificate: X509Certificate,
) {
    val certificatePem: String = toPem(certificate)
    val privateKeyPem: String = toPem(privateKey)
    val subjectHash: String = subjectHashOld(certificate)
    val androidFileName: String = "$subjectHash.0"
    private val leaves = ConcurrentHashMap<String, Leaf>()

    fun leaf(host: String): Leaf = leaves.getOrPut(host) { issue(host) }

    fun fingerprint(): String =
        MessageDigest.getInstance("SHA-256").digest(certificate.encoded)
            .joinToString(":") { "%02X".format(it) }

    private fun issue(host: String): Leaf {
        installBc()
        val keys = KeyPairGenerator.getInstance("RSA").apply { initialize(2048, random) }.generateKeyPair()
        val now = Date(System.currentTimeMillis() - 3_600_000)
        val exp = Date(System.currentTimeMillis() + 30L * 24 * 3600 * 1000)
        val subject = X500Name("CN=${cn(host)}")
        val builder = JcaX509v3CertificateBuilder(
            certificate,
            BigInteger(64, random).abs().plus(BigInteger.ONE),
            now,
            exp,
            subject,
            keys.public,
        )
        val ext = JcaX509ExtensionUtils()
        builder.addExtension(Extension.basicConstraints, true, BasicConstraints(false))
        builder.addExtension(Extension.keyUsage, true, KeyUsage(KeyUsage.digitalSignature or KeyUsage.keyEncipherment))
        builder.addExtension(Extension.extendedKeyUsage, false, ExtendedKeyUsage(KeyPurposeId.id_kp_serverAuth))
        builder.addExtension(Extension.subjectKeyIdentifier, false, ext.createSubjectKeyIdentifier(keys.public))
        builder.addExtension(Extension.subjectAlternativeName, false, GeneralNames(generalName(host)))
        val signer = JcaContentSignerBuilder("SHA256withRSA").setProvider("BC").build(privateKey)
        val cert = JcaX509CertificateConverter().setProvider("BC").getCertificate(builder.build(signer))
        return Leaf(keys.private, arrayOf(cert, certificate))
    }

    class Leaf(val privateKey: PrivateKey, val chain: Array<X509Certificate>) {
        val keyManager: X509ExtendedKeyManager = object : X509ExtendedKeyManager() {
            override fun getClientAliases(keyType: String?, issuers: Array<out Principal>?) = null
            override fun chooseClientAlias(keyType: Array<out String>?, issuers: Array<out Principal>?, socket: Socket?) = null
            override fun getServerAliases(keyType: String?, issuers: Array<out Principal>?) =
                if (keyType.equals("RSA", true)) arrayOf(ALIAS) else null
            override fun chooseServerAlias(keyType: String?, issuers: Array<out Principal>?, socket: Socket?) =
                if (keyType.equals("RSA", true)) ALIAS else null
            override fun chooseEngineServerAlias(keyType: String?, issuers: Array<out Principal>?, engine: SSLEngine?) =
                if (keyType.equals("RSA", true)) ALIAS else null
            override fun getCertificateChain(alias: String?) = if (alias == ALIAS) chain else null
            override fun getPrivateKey(alias: String?) = if (alias == ALIAS) privateKey else null
        }
    }

    companion object {
        private const val ALIAS = "sideglass"
        private val random = SecureRandom()

        fun generate(): CertificateAuthority {
            installBc()
            val keys = KeyPairGenerator.getInstance("RSA").apply { initialize(2048, random) }.generateKeyPair()
            val name = X500Name("CN=Sideglass Audit CA, O=Sideglass")
            val now = Date(System.currentTimeMillis() - 3_600_000)
            val exp = Date(System.currentTimeMillis() + 3650L * 24 * 3600 * 1000)
            val builder = JcaX509v3CertificateBuilder(
                name,
                BigInteger(64, random).abs().plus(BigInteger.ONE),
                now,
                exp,
                name,
                keys.public,
            )
            val ext = JcaX509ExtensionUtils()
            builder.addExtension(Extension.basicConstraints, true, BasicConstraints(true))
            builder.addExtension(Extension.keyUsage, true, KeyUsage(KeyUsage.keyCertSign or KeyUsage.cRLSign))
            builder.addExtension(Extension.subjectKeyIdentifier, false, ext.createSubjectKeyIdentifier(keys.public))
            val signer = JcaContentSignerBuilder("SHA256withRSA").setProvider("BC").build(keys.private)
            val cert = JcaX509CertificateConverter().setProvider("BC").getCertificate(builder.build(signer))
            return CertificateAuthority(keys.private, cert)
        }

        fun load(certificatePem: String, privateKeyPem: String): CertificateAuthority {
            val cert = CertificateFactory.getInstance("X.509")
                .generateCertificate(parsePem(certificatePem).inputStream()) as X509Certificate
            val key = KeyFactory.getInstance("RSA").generatePrivate(PKCS8EncodedKeySpec(parsePem(privateKeyPem)))
            return CertificateAuthority(key, cert)
        }

        /** OpenSSL subject_hash_old: MD5 of the subject DER, first four bytes, little-endian hex. */
        fun subjectHashOld(cert: X509Certificate): String {
            val subject = org.bouncycastle.asn1.x509.Certificate.getInstance(cert.encoded).subject.encoded
            val md5 = MessageDigest.getInstance("MD5").digest(subject)
            return "%02x%02x%02x%02x".format(md5[3], md5[2], md5[1], md5[0])
        }

        fun installBc() {
            if (Security.getProvider("BC") !is BouncyCastleProvider) {
                Security.removeProvider("BC")
                Security.insertProviderAt(BouncyCastleProvider(), 1)
            }
        }

        private fun generalName(host: String): GeneralName =
            if (isIp(host)) GeneralName(GeneralName.iPAddress, host) else GeneralName(GeneralName.dNSName, host)

        private fun cn(host: String): String =
            if (host.matches(Regex("[A-Za-z0-9._:-]{1,64}"))) host else "sideglass"

        private fun isIp(host: String): Boolean = host.matches(Regex("\\d+\\.\\d+\\.\\d+\\.\\d+")) || host.contains(':')

        private fun toPem(cert: X509Certificate): String = pem("CERTIFICATE", cert.encoded)

        private fun toPem(key: PrivateKey): String = pem("PRIVATE KEY", key.encoded)

        private fun pem(kind: String, der: ByteArray): String {
            val body = Base64.getMimeEncoder(64, byteArrayOf('\n'.code.toByte())).encodeToString(der)
            return "-----BEGIN $kind-----\n$body\n-----END $kind-----\n"
        }

        private fun parsePem(pem: String): ByteArray {
            val b64 = pem.lineSequence().filter { !it.startsWith("-----") && it.isNotBlank() }.joinToString("")
            return Base64.getDecoder().decode(b64)
        }
    }
}
