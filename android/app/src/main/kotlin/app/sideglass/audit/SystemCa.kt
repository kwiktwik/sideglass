package app.sideglass.audit

import app.sideglass.audit.core.CertificateAuthority

/**
 * Installs the audit CA as a system certificate without writing the system image.
 * Same approach as the desktop app: a tmpfs over the system store, and a bind mount
 * over the Conscrypt store in each app's mount namespace. Root only. Undone when the
 * audit stops, and also after reboot because these mounts are not persistent.
 */
object SystemCa {
    fun rooted(): Boolean = try {
        RootShell.exec("id", 15_000).contains("uid=0")
    } catch (_: Exception) {
        false
    }

    fun mount(ca: CertificateAuthority): String {
        val name = ca.androidFileName
        require(name.matches(Regex("[0-9a-f]{8}\\.0"))) { "bad certificate name" }
        val pem = ca.certificatePem
        require(!pem.contains("SIDEGLASS_CA_"))
        return RootShell.exec(installScript(name, pem), 60_000)
    }

    fun unmount(name: String): String {
        return RootShell.exec(removeScript(name), 60_000)
    }

    const val STILL_MOUNTED =
        "The audit certificate could not be removed from the system store. It will be retried when the app opens, and a reboot removes it."

    /** True when [unmount]'s output says the certificate is gone from every mount namespace. */
    fun removed(output: String): Boolean =
        output.lineSequence().any { it.trim() == "SIDEGLASS_CA_REMOVED" }

    /**
     * Undoes [mount], then checks every mount namespace. Prints SIDEGLASS_CA_REMOVED only when no
     * namespace still shows the certificate, and SIDEGLASS_CA_LEFT otherwise.
     */
    fun removeScript(name: String): String {
        require(name.matches(Regex("[0-9a-f]{8}\\.0"))) { "bad certificate name" }
        return """
            NAME=$name
            SYS=/system/etc/security/cacerts
            APEX=/apex/com.android.conscrypt/cacerts
            for p in /proc/[0-9]*; do
              nsenter --mount=${'$'}p/ns/mnt -- /system/bin/umount ${'$'}APEX 2>/dev/null
              nsenter --mount=${'$'}p/ns/mnt -- /system/bin/umount -l ${'$'}APEX 2>/dev/null
            done
            umount ${'$'}SYS 2>/dev/null
            umount -l ${'$'}SYS 2>/dev/null
            LEFT=0
            [ -f ${'$'}SYS/${'$'}NAME ] && LEFT=1
            [ -f ${'$'}APEX/${'$'}NAME ] && LEFT=1
            DONE=" "
            for p in /proc/[0-9]*; do
              ns=${'$'}(readlink ${'$'}p/ns/mnt 2>/dev/null) || continue
              case "${'$'}DONE" in *" ${'$'}ns "*) continue ;; esac
              DONE="${'$'}DONE${'$'}ns "
              nsenter --mount=${'$'}p/ns/mnt -- /system/bin/sh -c "[ -f ${'$'}SYS/${'$'}NAME ] || [ -f ${'$'}APEX/${'$'}NAME ]" 2>/dev/null && LEFT=1
            done
            rm -f /data/local/tmp/${'$'}NAME
            if [ ${'$'}LEFT = 0 ]; then echo SIDEGLASS_CA_REMOVED; else echo SIDEGLASS_CA_LEFT; fi
        """.trimIndent()
    }

    private fun installScript(name: String, pem: String): String = buildString {
        appendLine("NAME=$name")
        appendLine("PEM=/data/local/tmp/\$NAME")
        appendLine("WORK=/data/local/tmp/sideglass-audit-cacerts")
        appendLine("APEX=/apex/com.android.conscrypt/cacerts")
        appendLine("SYS=/system/etc/security/cacerts")
        appendLine("cat > \$PEM << 'SIDEGLASS_PEM'")
        append(pem)
        if (!pem.endsWith("\n")) appendLine()
        appendLine("SIDEGLASS_PEM")
        appendLine("if [ ! -f \"\$SYS/\$NAME\" ]; then")
        appendLine("  rm -rf \$WORK && mkdir -p \$WORK")
        appendLine("  if [ -d \$APEX ]; then cp \$APEX/* \$WORK/; else cp \$SYS/* \$WORK/; fi")
        appendLine("  cp \$PEM \$WORK/\$NAME")
        appendLine("  if mount -t tmpfs tmpfs \$SYS; then")
        appendLine("    cp \$WORK/* \$SYS/")
        appendLine("    chown root:root \$SYS/*")
        appendLine("    chmod 644 \$SYS/*")
        appendLine("    chcon u:object_r:system_file:s0 \$SYS \$SYS/* 2>/dev/null")
        appendLine("  else")
        appendLine("    echo SIDEGLASS_CA_FAIL")
        appendLine("  fi")
        appendLine("fi")
        appendLine("if [ -d \$APEX ]; then")
        appendLine("  [ -f \$APEX/\$NAME ] || mount --bind \$SYS \$APEX")
        appendLine("  DONE=\" \"")
        appendLine("  for p in /proc/[0-9]*; do")
        appendLine("    ns=\$(readlink \$p/ns/mnt 2>/dev/null) || continue")
        appendLine("    case \"\$DONE\" in *\" \$ns \"*) continue ;; esac")
        appendLine("    DONE=\"\$DONE\$ns \"")
        appendLine("    nsenter --mount=\$p/ns/mnt -- /system/bin/sh -c \"[ -f \$APEX/\$NAME ] || /system/bin/mount --bind \$SYS \$APEX\" 2>/dev/null")
        appendLine("  done")
        appendLine("fi")
        appendLine("[ -f \$SYS/\$NAME ] && echo SIDEGLASS_CA_OK")
    }
}
