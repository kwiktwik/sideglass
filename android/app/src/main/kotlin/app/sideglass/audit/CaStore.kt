package app.sideglass.audit

import android.content.Context
import app.sideglass.audit.core.CertificateAuthority
import java.io.File

object CaStore {
    fun load(context: Context): CertificateAuthority {
        val dir = File(context.filesDir, "ca").apply { mkdirs() }
        val cert = File(dir, "ca.pem")
        val key = File(dir, "ca.key")
        if (cert.exists() && key.exists()) {
            return runCatching { CertificateAuthority.load(cert.readText(), key.readText()) }.getOrElse {
                cert.delete()
                key.delete()
                create(cert, key)
            }
        }
        return create(cert, key)
    }

    private fun create(cert: File, key: File): CertificateAuthority {
        val created = CertificateAuthority.generate()
        cert.writeText(created.certificatePem)
        key.writeText(created.privateKeyPem)
        return created
    }
}
