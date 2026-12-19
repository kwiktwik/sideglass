/**
 * The Frida agent injected into one app process at launch.
 *
 * Original code (Apache-2.0), written for Sideglass. It makes apps on the capture
 * phone behave like apps on a normal, certified phone:
 *
 *   1. TLS — trust the Sideglass CA and drop certificate pinning, so the capture
 *      proxy sees HTTPS bodies instead of "Refused TLS" entries (Java layer plus
 *      native BoringSSL for apps that pin below the Java TLS stack).
 *   2. Disguise — hide the usual root / emulator / injection indicators from
 *      client-side checks (RootBeer-style file and shell probes, qemu properties,
 *      build fields, package scans, string scans over process maps and status).
 *   3. PairIP — skip the Java-side PairIP signature and licence checks and mask
 *      the common native libpairipcore.so checks (system properties, /proc maps and
 *      status, root/Frida artifact paths and directory entries). This is a
 *      clean-room hook of the observable checks (the reference tools have no declared
 *      licence, so none of their code is used); classes an app does not carry are
 *      skipped silently, and VMRunner is not required. Direct-syscall checks, deeper
 *      native integrity probes and server-verified attestation can still refuse.
 *   4. Verdicts (experimental) — for apps that read Play Integrity or SafetyNet
 *      verdicts locally, rewrite the response to a passing verdict. Verdicts
 *      verified by the app's own server (a Google-signed token) can never be
 *      faked from the client; that limit is by design, not a bug.
 */

// Native filter for the checks libpairipcore.so and similar protectors make.
// C-only listeners on libc entry points are safe before resume (the same reason
// the original maps filter was); JavaScript callbacks on read() ran on the linker
// thread and SIGSEGV'd React Native, so read() stays unhooked. open()/openat()
// (including _FORTIFY_SOURCE __open_2/__openat_2) swap /proc/self/maps and
// /proc/self/status for scrubbed memfd snapshots and hide root/Frida artifact
// paths. System property reads are sanitized for emulator/root values, access
// and stat calls fail on artifact paths, and directory listings have artifact
// names (frida, magisk, su, our .sgsys, ...) rewritten in place.
const MAPS_FILTER_C = `#include <gum/guminterceptor.h>

#define SNAP_MAX 2097152
#define PROP_OUT 160

static const char *WORDS[] = {
  "frida", "xposed", "magisk", "zygisk", "linjector", "gadget",
  "lsposed", "shamiko", "riru", "sgsys"
};
static const int WLEN[] = { 5, 6, 6, 6, 9, 6, 7, 7, 4, 5 };
static const int NWORDS = 10;

static const char *HIDE_WORDS[] = {
  "frida", "xposed", "magisk", "zygisk", "supersu", "superuser",
  "daemonsu", "busybox", "lsposed", "shamiko", "riru", "sgsys"
};
static const int NHIDE = 12;

static const char *EMU_KEYS[] = { "qemu", "goldfish", "ranchu", "vbox", "genymotion", "gmo" };
static const int NEMU_KEYS = 6;

static const char *EMU_VALUES[] = {
  "sdk_gphone", "generic_x86", "generic_arm", "goldfish", "ranchu",
  "qemu", "emulator", "vbox", "genymotion", "android sdk built for"
};
static const int NEMU_VALUES = 10;

extern long sg_read(int fd, void *buf, unsigned long count);
extern long sg_write(int fd, const void *buf, unsigned long count);
extern int sg_close(int fd);
extern long sg_lseek(int fd, long offset, int whence);
extern int sg_memfd(const char *name, unsigned int flags);
extern int sg_closedir(void *dir);
extern int *sg_errno(void);

typedef struct _SgCall {
  int kind;
  void *cb;
  void *cookie;
} SgCall;

typedef void (*SgPropCallback)(void *cookie, const char *name, const char *value, unsigned int serial);

static void sg_prop_cb(void *cookie, const char *name, const char *value, unsigned int serial);

static int lower(int c) {
  if (c >= 'A' && c <= 'Z') return c - 'A' + 'a';
  return c;
}

static int cstr_len(const char *s, int max) {
  int n = 0;
  while (n < max && s[n] != 0) n++;
  return n;
}

static int same(const char *a, const char *b) {
  int i = 0;
  while (a[i] != 0 && b[i] != 0) {
    if (a[i] != b[i]) return 0;
    i++;
  }
  return a[i] == b[i];
}

static int has_prefix(const char *s, const char *p) {
  int i = 0;
  while (p[i] != 0) {
    if (s[i] != p[i]) return 0;
    i++;
  }
  return 1;
}

static int contains_ci(const char *s, const char *needle) {
  int len = cstr_len(s, 512);
  int m = cstr_len(needle, 64);
  int i;
  int j;
  if (m == 0) return 1;
  for (i = 0; i + m <= len; i++) {
    int ok = 1;
    for (j = 0; j < m; j++) {
      if (lower((unsigned char) s[i + j]) != lower((unsigned char) needle[j])) {
        ok = 0;
        break;
      }
    }
    if (ok) return 1;
  }
  return 0;
}

static int ends_with(const char *s, int len, const char *suf) {
  int m = cstr_len(suf, 64);
  int i;
  if (len < m) return 0;
  for (i = 0; i < m; i++) if (s[len - m + i] != suf[i]) return 0;
  return 1;
}

static void set_errno(int e) {
  int *p = sg_errno();
  if (p != 0) *p = e;
}

static void scrub(char *buf, long n) {
  long i;
  int w;
  if (n <= 0) return;
  for (i = 0; i < n; i++) {
    for (w = 0; w < NWORDS; w++) {
      int len = WLEN[w];
      int j;
      int match;
      if (i + len > n) continue;
      match = 1;
      for (j = 0; j < len; j++) {
        if (lower((unsigned char) buf[i + j]) != WORDS[w][j]) {
          match = 0;
          break;
        }
      }
      if (!match) continue;
      for (j = 0; j < len; j++) buf[i + j] = ' ';
      i += len - 1;
      break;
    }
  }
}

/* In /proc/self/status, report TracerPid as 0 regardless of its digits. */
static void scrub_tracerpid(char *buf, long n, int *match, int *digits) {
  static const char TARGET[] = "TracerPid:";
  long i;
  int m = *match;
  int d = *digits;
  for (i = 0; i < n; i++) {
    char ch = buf[i];
    if (d) {
      if (ch >= '0' && ch <= '9') buf[i] = '0';
      else if (ch == '\n') d = 0;
      continue;
    }
    if (ch == TARGET[m]) {
      m++;
      if (TARGET[m] == 0) {
        d = 1;
        m = 0;
      }
    } else {
      m = (ch == 'T') ? 1 : 0;
    }
  }
  *match = m;
  *digits = d;
}

static int path_ok(const void *p) {
  unsigned long long v = (unsigned long long) (unsigned long) p;
  if (v < 0x10000ULL) return 0;
  if (v > 0x00FFFFFFFFFFFFFFULL) return 0;
  return 1;
}

static int path_hidden(const char *p) {
  int len = cstr_len(p, 1024);
  int i;
  if (len <= 0 || len >= 1024) return 0;
  if (same(p, "/su") || has_prefix(p, "/su/")) return 1;
  if (same(p, "/data/adb") || has_prefix(p, "/data/adb/")) return 1;
  for (i = 0; i < NHIDE; i++) if (contains_ci(p, HIDE_WORDS[i])) return 1;
  for (i = len - 1; i >= 0; i--) {
    if (p[i] == '/') {
      const char *base = p + i + 1;
      return lower((unsigned char) base[0]) == 's' &&
        lower((unsigned char) base[1]) == 'u' && base[2] == 0;
    }
  }
  return lower((unsigned char) p[0]) == 's' &&
    lower((unsigned char) p[1]) == 'u' && p[2] == 0;
}

/* 0 = leave alone, 1 = /proc/self/maps, 2 = /proc/self/status, 3 = hide. */
static int path_kind(const void *path) {
  const char *p = (const char *) path;
  int len;
  if (!path_ok(path)) return 0;
  len = cstr_len(p, 1024);
  if (len <= 0 || len >= 1024) return 0;
  if (path_hidden(p)) return 3;
  if (ends_with(p, len, "/proc/self/maps")) return 1;
  if (ends_with(p, len, "/proc/self/status")) return 2;
  return 0;
}

static int identity_key(const char *key) {
  return has_prefix(key, "ro.build.") || has_prefix(key, "ro.product.") ||
    has_prefix(key, "ro.boot.") || has_prefix(key, "ro.vendor.build.") ||
    has_prefix(key, "ro.system.build.") || has_prefix(key, "ro.odm.build.") ||
    has_prefix(key, "ro.system_ext.build.") || has_prefix(key, "ro.bootimage.");
}

static int prop_rewrite(const char *key, char *out, int outsz) {
  const char *v = 0;
  if (same(key, "ro.debuggable")) v = "0";
  else if (same(key, "ro.secure")) v = "1";
  else if (same(key, "ro.build.type")) v = "user";
  else if (same(key, "ro.build.tags")) v = "release-keys";
  else if (same(key, "ro.boot.vbmeta.device_state")) v = "locked";
  else if (same(key, "ro.boot.verifiedbootstate")) v = "green";
  else if (same(key, "ro.boot.flash.locked")) v = "1";
  else if (same(key, "ro.hardware")) v = "akita";
  else if (same(key, "ro.product.model")) v = "Pixel 8a";
  else if (same(key, "ro.product.brand")) v = "google";
  else if (same(key, "ro.product.manufacturer")) v = "Google";
  else if (same(key, "ro.product.name")) v = "akita";
  else if (same(key, "ro.product.device")) v = "akita";
  else if (same(key, "ro.build.flavor")) v = "akita-user";
  else if (same(key, "ro.build.product")) v = "akita";
  /* Version, fingerprint, id and description stay the phone's own. A hardcoded Android 15
   * build disagrees with the runtime on any other version, and with Build.VERSION. */
  if (v == 0) return -1;
  {
    int i;
    int n = cstr_len(v, outsz - 1);
    for (i = 0; i < n; i++) out[i] = v[i];
    out[n] = 0;
    return n;
  }
}

/* -1 = unchanged, >= 0 = replacement value length (0 = empty). */
static int prop_sanitize(const char *key, const char *value, char *out, int outsz) {
  int i;
  int n;
  if (key == 0) return -1;
  n = prop_rewrite(key, out, outsz);
  if (n >= 0) return n;
  for (i = 0; i < NEMU_KEYS; i++) {
    if (contains_ci(key, EMU_KEYS[i])) {
      out[0] = 0;
      return 0;
    }
  }
  if (identity_key(key) && value != 0 && value[0] != 0) {
    for (i = 0; i < NEMU_VALUES; i++) {
      if (contains_ci(value, EMU_VALUES[i])) {
        out[0] = 0;
        return 0;
      }
    }
  }
  return -1;
}

static void sanitize_prop_get(GumInvocationContext *ic) {
  const char *name = (const char *) gum_invocation_context_get_nth_argument(ic, 0);
  char *buf = (char *) gum_invocation_context_get_nth_argument(ic, 1);
  char out[PROP_OUT];
  int i;
  int n;
  int len = (int) (long) gum_invocation_context_get_return_value(ic);
  if (len < 0 || !path_ok(name) || !path_ok(buf)) return;
  n = prop_sanitize(name, buf, out, PROP_OUT);
  if (n < 0) return;
  if (n > 91) n = 91;
  for (i = 0; i < n; i++) buf[i] = out[i];
  buf[n] = 0;
  gum_invocation_context_replace_return_value(ic, (gpointer) (long) n);
}

static void sanitize_prop_read(GumInvocationContext *ic) {
  char *name = (char *) gum_invocation_context_get_nth_argument(ic, 1);
  char *buf = (char *) gum_invocation_context_get_nth_argument(ic, 2);
  char out[PROP_OUT];
  int i;
  int n;
  int len = (int) (long) gum_invocation_context_get_return_value(ic);
  if (len < 0 || !path_ok(name) || !path_ok(buf) || name[0] == 0) return;
  n = prop_sanitize(name, buf, out, PROP_OUT);
  if (n < 0) return;
  if (n > 91) n = 91;
  for (i = 0; i < n; i++) buf[i] = out[i];
  buf[n] = 0;
  gum_invocation_context_replace_return_value(ic, (gpointer) (long) n);
}

static void sg_prop_cb(void *cookie, const char *name, const char *value, unsigned int serial) {
  SgCall *c = (SgCall *) cookie;
  char out[PROP_OUT];
  const char *use = value;
  int n = prop_sanitize(name, value, out, PROP_OUT);
  if (n >= 0) {
    out[n] = 0;
    use = out;
  }
  if (c != 0 && c->cb != 0) {
    ((SgPropCallback) c->cb)(c->cookie, name, use, serial);
  }
}

static void sanitize_path_result(GumInvocationContext *ic, int argIndex) {
  const char *path = (const char *) gum_invocation_context_get_nth_argument(ic, argIndex);
  if (!path_ok(path) || !path_hidden(path)) return;
  set_errno(2);
  gum_invocation_context_replace_return_value(ic, (gpointer) (long) -1);
}

static void sanitize_opendir(GumInvocationContext *ic) {
  const char *path = (const char *) gum_invocation_context_get_nth_argument(ic, 0);
  void *dir = (void *) gum_invocation_context_get_return_value(ic);
  if (!path_ok(path) || !path_hidden(path)) return;
  if (dir != 0) sg_closedir(dir);
  set_errno(2);
  gum_invocation_context_replace_return_value(ic, 0);
}

static int name_hidden(const char *name, int len) {
  int i;
  if (len == 2 && lower((unsigned char) name[0]) == 's' &&
    lower((unsigned char) name[1]) == 'u') return 1;
  for (i = 0; i < NHIDE; i++) {
    int m = cstr_len(HIDE_WORDS[i], 32);
    int at;
    if (m > len) continue;
    for (at = 0; at + m <= len; at++) {
      int j;
      int ok = 1;
      for (j = 0; j < m; j++) {
        if (lower((unsigned char) name[at + j]) != lower((unsigned char) HIDE_WORDS[i][j])) {
          ok = 0;
          break;
        }
      }
      if (ok) return 1;
    }
  }
  return 0;
}

static void sanitize_dirent(GumInvocationContext *ic) {
  char *ent = (char *) gum_invocation_context_get_return_value(ic);
  char *name;
  int len;
  int i;
  if (!path_ok(ent)) return;
  /* bionic struct dirent: ino(8), off(8), reclen(2), type(1), d_name at 19. */
  name = ent + 19;
  len = cstr_len(name, 256);
  if (len <= 0 || len >= 256) return;
  if (!name_hidden(name, len)) return;
  for (i = 0; i < len; i++) name[i] = 'x';
}

static void swap_snapshot(GumInvocationContext *ic, int kind) {
  int fd = (int) (long) gum_invocation_context_get_return_value(ic);
  int mfd;
  char buf[4096];
  long total = 0;
  long n;
  long off;
  int tp_match = 0;
  int tp_digits = 0;
  if (fd < 0) return;
  mfd = sg_memfd("sg", 0);
  if (mfd < 0) return;
  for (;;) {
    n = sg_read(fd, buf, sizeof(buf));
    if (n < 0) goto fail;
    if (n == 0) break;
    total += n;
    if (total > SNAP_MAX) goto fail;
    scrub(buf, n);
    if (kind == 2) scrub_tracerpid(buf, n, &tp_match, &tp_digits);
    off = 0;
    while (off < n) {
      long w = sg_write(mfd, buf + off, (unsigned long) (n - off));
      if (w <= 0) goto fail;
      off += w;
    }
  }
  if (sg_lseek(mfd, 0, 0) < 0) goto fail;
  sg_close(fd);
  gum_invocation_context_replace_return_value(ic, (gpointer) (gsize) mfd);
  return;
fail:
  sg_close(mfd);
}

void onEnter(GumInvocationContext *ic) {
  int tag = (int) (gsize) gum_invocation_context_get_listener_function_data(ic);
  SgCall *c;
  const void *path;
  if (tag == 4) {
    c = gum_invocation_context_get_listener_invocation_data(ic, sizeof(SgCall));
    if (c == 0) return;
    c->kind = 4;
    c->cb = gum_invocation_context_get_nth_argument(ic, 1);
    c->cookie = gum_invocation_context_get_nth_argument(ic, 2);
    gum_invocation_context_replace_nth_argument(ic, 1, (gpointer) sg_prop_cb);
    gum_invocation_context_replace_nth_argument(ic, 2, (gpointer) c);
    return;
  }
  if (tag != 1 && tag != 2) return;
  c = gum_invocation_context_get_listener_invocation_data(ic, sizeof(SgCall));
  if (c == 0) return;
  path = gum_invocation_context_get_nth_argument(ic, tag == 2 ? 1 : 0);
  c->kind = path_kind(path);
}

void onLeave(GumInvocationContext *ic) {
  int tag = (int) (gsize) gum_invocation_context_get_listener_function_data(ic);
  if (tag == 1 || tag == 2) {
    SgCall *c = gum_invocation_context_get_listener_invocation_data(ic, sizeof(SgCall));
    if (c == 0) return;
    if (c->kind == 3) {
      int fd = (int) (long) gum_invocation_context_get_return_value(ic);
      if (fd >= 0) {
        sg_close(fd);
        set_errno(2);
        gum_invocation_context_replace_return_value(ic, (gpointer) (long) -1);
      }
    } else if (c->kind == 1 || c->kind == 2) {
      swap_snapshot(ic, c->kind);
    }
    return;
  }
  if (tag == 3) sanitize_prop_get(ic);
  else if (tag == 9) sanitize_prop_read(ic);
  else if (tag == 5) sanitize_path_result(ic, 0);
  else if (tag == 6) sanitize_path_result(ic, 1);
  else if (tag == 8) sanitize_opendir(ic);
  else if (tag == 7) sanitize_dirent(ic);
}

int sg_scrub_ok(void) {
  char a[6];
  char out[PROP_OUT];
  int i;
  a[0] = 'F';
  a[1] = 'r';
  a[2] = 'i';
  a[3] = 'd';
  a[4] = 'a';
  a[5] = 'Z';
  scrub(a, 5);
  if (a[5] != 'Z') return 0;
  for (i = 0; i < 5; i++) if (a[i] != ' ') return 0;
  if (prop_sanitize("ro.debuggable", "1", out, PROP_OUT) != 1) return 0;
  if (out[0] != '0') return 0;
  if (prop_sanitize("ro.kernel.qemu", "1", out, PROP_OUT) != 0) return 0;
  if (prop_sanitize("ro.hardware", "ranchu", out, PROP_OUT) < 0) return 0;
  if (same(out, "akita") == 0) return 0;
  if (prop_sanitize("ro.build.version.sdk", "33", out, PROP_OUT) != -1) return 0;
  if (prop_sanitize("ro.build.version.release", "13", out, PROP_OUT) != -1) return 0;
  if (prop_sanitize("ro.build.version.security_patch", "2022-12-05", out, PROP_OUT) != -1) return 0;
  if (prop_sanitize("ro.build.id", "TQ3A.230805.001", out, PROP_OUT) != -1) return 0;
  return 1;
}
`

export const AGENT_SOURCE = String.raw`
'use strict'

var MAPS_FILTER_C = ${JSON.stringify(MAPS_FILTER_C)}

function sgLog(level, text) { send({ sg: 'log', level: level, text: String(text) }) }
function sgTry(name, fn) {
  try { fn(); sgLog('debug', name + ' ok') } catch (e) { sgLog('debug', name + ' skipped (' + e + ')') }
}
var pinned = []
function pin(cb) { pinned.push(cb); return cb }

/* --- what a normal phone looks like --- */

// Device name only — Pixel 8a (akita) — kept identical to prop_rewrite in the CModule.
// Build.VERSION, fingerprint, ID and DISPLAY stay the phone's own so they match the runtime.
var BUILD_SPOOF = {
  MODEL: 'Pixel 8a',
  BRAND: 'google',
  MANUFACTURER: 'Google',
  PRODUCT: 'akita',
  DEVICE: 'akita',
  HARDWARE: 'akita',
  TAGS: 'release-keys',
  TYPE: 'user',
}

// Same value list as EMU_VALUES in the CModule. An emulator fingerprint is cleared, not
// replaced with another Android version, so Build.FINGERPRINT agrees with the native read.
var EMU_VALUE = /sdk_gphone|generic_x86|generic_arm|goldfish|ranchu|qemu|emulator|vbox|genymotion|android sdk built for/i

var PROP_REWRITES = {
  'ro.debuggable': '0',
  'ro.secure': '1',
  'ro.build.type': 'user',
  'ro.build.tags': 'release-keys',
  'ro.boot.vbmeta.device_state': 'locked',
  'ro.boot.verifiedbootstate': 'green',
  'ro.boot.flash.locked': '1',
  'ro.hardware': 'akita',
  'ro.product.model': 'Pixel 8a',
  'ro.product.brand': 'google',
  'ro.product.manufacturer': 'Google',
  'ro.product.name': 'akita',
  'ro.product.device': 'akita',
  'ro.build.flavor': 'akita-user',
  'ro.build.product': 'akita',
}

// Same prefixes as identity_key in the CModule.
var IDENTITY_KEY = /^ro\.(build|product|boot|vendor\.build|system\.build|odm\.build|system_ext\.build|bootimage)\./

// Kept in step with the native HIDE_WORDS / path_hidden list in the CModule so the Java
// File.exists layer hides the same paths (/data/adb, riru, sgsys, daemonsu) the native layer does.
var HIDE_PATH = /\/su\b|\/data\/adb|supersu|superuser|daemonsu|magisk|busybox|frida|xposed|edxposed|lsposed|zygisk|shamiko|riru|sgsys/i

var HIDE_PKGS = [
  'com.topjohnwu.magisk', 'eu.chainfire.supersu', 'com.koushikdutta.superuser',
  'com.thirdparty.superuser', 'com.noshufou.android.su', 'yellow.very.su',
  'de.robv.android.xposed.installer', 'org.lsposed.manager', 'me.weishu.exp',
]

function sanitizeProp(key, value) {
  if (key === null || key === undefined) return value
  var k = String(key)
  if (/qemu|goldfish|ranchu|vbox|genymotion|gmo/i.test(k)) return ''
  if (PROP_REWRITES[k] !== undefined) return PROP_REWRITES[k]
  // Same as prop_sanitize: an emulator identity value is cleared, so SystemProperties.get
  // agrees with Build and __system_property_get.
  if (IDENTITY_KEY.test(k) && value && EMU_VALUE.test(String(value))) return ''
  return value
}

function probeText(cmd) {
  if (cmd === null || cmd === undefined) return ''
  if (Array.isArray(cmd)) return cmd.join(' ')
  return String(cmd)
}

function isRootProbe(cmd) {
  return /(^|\/|\s)su(\s|$)|magisk|busybox|getenforce/i.test(cmd)
}

/* --- verdict rewriting (local reads only) --- */

var B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

function b64urlToBytes(s) {
  var t = s.replace(/-/g, '+').replace(/_/g, '/')
  while (t.length % 4 !== 0) t += '='
  var out = [], buf = 0, bits = 0
  for (var i = 0; i < t.length; i++) {
    var c = B64.indexOf(t.charAt(i))
    if (c < 0) continue
    buf = (buf << 6) | c
    bits += 6
    if (bits >= 8) { bits -= 8; out.push((buf >> bits) & 0xff) }
  }
  return out
}

function bytesToB64url(bytes) {
  var out = '', buf = 0, bits = 0
  for (var i = 0; i < bytes.length; i++) {
    buf = (buf << 8) | bytes[i]
    bits += 8
    while (bits >= 6) { bits -= 6; out += B64.charAt((buf >> bits) & 63) }
  }
  if (bits > 0) out += B64.charAt((buf << (6 - bits)) & 63)
  return out.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function bytesToString(bytes) {
  var s = ''
  for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i])
  return s
}

function stringToBytes(s) {
  var b = []
  for (var i = 0; i < s.length; i++) {
    var c = s.charCodeAt(i)
    if (c > 127) {
      if (c < 2048) b.push(0xc0 | (c >> 6), 0x80 | (c & 63))
      else b.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63))
    } else b.push(c)
  }
  return b
}

/** Rewrite a decoded 3-part JWS. Play Integrity token() is a 5-part JWE; those bytes are not a verdict we can sign. */
function rewriteVerdicts(s) {
  if (typeof s !== 'string') return s
  var parts = s.split('.')
  if (parts.length !== 3) return s
  var payload
  try { payload = JSON.parse(bytesToString(b64urlToBytes(parts[1]))) } catch (e) { return s }
  if (payload === null || typeof payload !== 'object') return s
  var changed = false
  var verdicts = ['MEETS_DEVICE_INTEGRITY', 'MEETS_BASIC_INTEGRITY', 'MEETS_STRONG_INTEGRITY']
  var device = payload.deviceIntegrity
  if (device !== null && typeof device === 'object' && !Array.isArray(device)) {
    device.deviceRecognitionVerdict = verdicts
    changed = true
  } else if (Array.isArray(device) || (device === undefined && (payload.requestDetails !== undefined || payload.appIntegrity !== undefined))) {
    payload.deviceIntegrity = { deviceRecognitionVerdict: verdicts }
    changed = true
  }
  if (payload.appIntegrity !== undefined && payload.appIntegrity.appRecognitionVerdict !== undefined) {
    payload.appIntegrity.appRecognitionVerdict = 'PLAY_RECOGNIZED'
    changed = true
  }
  if (payload.ctsProfileMatch !== undefined) { payload.ctsProfileMatch = true; changed = true }
  if (payload.basicIntegrity !== undefined) { payload.basicIntegrity = true; changed = true }
  if (!changed) return s
  return parts[0] + '.' + bytesToB64url(stringToBytes(JSON.stringify(payload))) + '.' + parts[2]
}

function hookStringResults(clsName) {
  var C = Java.use(clsName)
  var methods = C.class.getDeclaredMethods()
  for (var i = 0; i < methods.length; i++) {
    var m = methods[i]
    if (String(m.getReturnType().getName()) !== 'java.lang.String') continue
    var name = String(m.getName())
    ;(function (name) {
      C[name].overloads.forEach(function (ov) {
        ov.implementation = function () {
          var result = this[name].apply(this, arguments)
          try {
            var rewritten = rewriteVerdicts(result)
            if (rewritten !== result) {
              sgLog('info', 'verdicts rewritten via ' + clsName + '.' + name)
              return rewritten
            }
          } catch (e) {}
          return result
        }
      })
    })(name)
  }
}

function scanForVerdictClasses() {
  Java.perform(function () {
    var found = []
    Java.enumerateLoadedClasses({
      onMatch: function (name) {
        if (/IntegrityTokenResponse|IntegrityVerdictResponse|AttestationResponse/.test(name)) found.push(name)
      },
      onComplete: function () {
        found.forEach(function (n) {
          sgTry('verdict hook ' + n, function () { hookStringResults(n) })
        })
      },
    })
  })
}

/* --- native helpers (work with or without Java) --- */

function globalExport(name) {
  try { var m = Module.getGlobalExportByName(name); if (m !== null) return m } catch (e) {}
  try { return Module.findExportByName(null, name) } catch (e) {}
  return null
}

function hookNative() {
  ;['SSL_CTX_set_custom_verify', 'SSL_set_custom_verify'].forEach(function (fname) {
    sgTry('native ' + fname, function () {
      var p = globalExport(fname)
      if (p === null) throw new Error('symbol not found')
      var ok = pin(new NativeCallback(function (ssl, alert) { return 0 }, 'int', ['pointer', 'pointer']))
      Interceptor.attach(p, { onEnter: function (args) { args[2] = ok } })
    })
  })
  sgTry('native SSL_get_verify_result', function () {
    var p = globalExport('SSL_get_verify_result')
    if (p === null) throw new Error('symbol not found')
    Interceptor.replace(p, pin(new NativeCallback(function () { return 0 }, 'long', ['pointer'])))
  })
}

var mapsInstalled = false
var mapsWanted = false

function installMapsFilter(finalAttempt) {
  if (mapsInstalled) return
  try {
    var openAddr = globalExport('open')
    var openatAddr = globalExport('openat')
    var readAddr = globalExport('read')
    var writeAddr = globalExport('write')
    var closeAddr = globalExport('close')
    var lseekAddr = globalExport('lseek')
    var memfdAddr = globalExport('memfd_create')
    var closedirAddr = globalExport('closedir')
    var errnoAddr = globalExport('__errno')
    if ((openAddr === null && openatAddr === null) || readAddr === null || writeAddr === null || closeAddr === null || lseekAddr === null || memfdAddr === null || closedirAddr === null || errnoAddr === null) {
      throw new Error('libc symbols missing')
    }
    var cm = new CModule(MAPS_FILTER_C, {
      sg_read: readAddr,
      sg_write: writeAddr,
      sg_close: closeAddr,
      sg_lseek: lseekAddr,
      sg_memfd: memfdAddr,
      sg_closedir: closedirAddr,
      sg_errno: errnoAddr,
    })
    pin(cm)
    var scrubOk = new NativeFunction(cm.sg_scrub_ok, 'int', [])
    if (scrubOk() !== 1) throw new Error('scrub failed')
    var armed = {}
    function arm(addr, tag) {
      if (addr === null) return
      var key = addr.toString()
      if (armed[key]) return
      armed[key] = true
      pin(Interceptor.attach(addr, cm, tag))
    }
    // openat first. On Android it is the call the linker and libc actually make.
    arm(openatAddr, ptr(2))
    arm(openAddr, ptr(1))
    // _FORTIFY_SOURCE builds turn 2-arg open(path, flags) into __open_2 and 3-arg
    // openat(fd, path, flags) into __openat_2; both call the hidden __openat syscall,
    // never the public symbols above. Same argument layout, so the same tags apply.
    arm(globalExport('__openat_2'), ptr(2))
    arm(globalExport('__open_2'), ptr(1))
    // libpairipcore.so resolves the property reader dynamically from libc and uses
    // access/opendir/readdir for root and Frida artifact checks. Same C filter.
    arm(globalExport('__system_property_get'), ptr(3))
    arm(globalExport('__system_property_read_callback'), ptr(4))
    arm(globalExport('__system_property_read'), ptr(9))
    arm(globalExport('access'), ptr(5))
    arm(globalExport('faccessat'), ptr(6))
    arm(globalExport('stat'), ptr(5))
    arm(globalExport('lstat'), ptr(5))
    arm(globalExport('fstatat'), ptr(6))
    arm(globalExport('opendir'), ptr(8))
    arm(globalExport('readdir'), ptr(7))
    mapsInstalled = true
    sgLog('debug', 'native PairIP/proc filter ok')
  } catch (e) {
    if (finalAttempt) sgLog('warn', 'native maps scan filter skipped (' + e + ')')
  }
}

/* --- TLS libraries bundled inside the app (cronet, conscrypt, a private BoringSSL, Flutter) ---
 * Their verify functions are module-local, so the global-export hooks above never see them. */

var tlsHooked = {}
var tlsAccept = null

function tlsOnce(address, install) {
  if (!address || address.isNull()) return false
  var key = address.toString()
  if (tlsHooked[key]) return false
  try { install(address); tlsHooked[key] = true; return true } catch (e) { return false }
}

function isExecutable(address) {
  if (!address || address.isNull()) return false
  try {
    var range = Process.findRangeByAddress(address)
    return Boolean(range && range.protection.indexOf('x') !== -1)
  } catch (e) { return false }
}

/** Exported symbol, or (Flutter only, which strips exports) a function symbol. Never a data symbol. */
function tlsSymbol(mod, name) {
  try { var exp = mod.findExportByName(name); if (isExecutable(exp)) return exp } catch (e) {}
  if (!/flutter/i.test(mod.name) || typeof mod.enumerateSymbols !== 'function') return null
  try {
    var syms = mod.enumerateSymbols()
    for (var i = 0; i < syms.length; i++) {
      if (syms[i].name === name && syms[i].type === 'function' && isExecutable(syms[i].address)) return syms[i].address
    }
  } catch (e) {}
  return null
}

function tlsCustomVerify(address) {
  return tlsOnce(address, function (target) {
    var listener = { onEnter: function (args) { args[1] = ptr(0); args[2] = tlsAccept } }
    pin(listener)
    Interceptor.attach(target, listener)
  })
}

function tlsVerifyNone(address) {
  return tlsOnce(address, function (target) {
    var listener = { onEnter: function (args) { args[1] = ptr(0); args[2] = ptr(0) } }
    pin(listener)
    Interceptor.attach(target, listener)
  })
}

function tlsReturn(address, value) {
  return tlsOnce(address, function (target) {
    var listener = { onLeave: function (ret) { ret.replace(value) } }
    pin(listener)
    Interceptor.attach(target, listener)
  })
}

function scanTlsModules() {
  if (tlsAccept === null) tlsAccept = pin(new NativeCallback(function () { return 0 }, 'int', ['pointer', 'pointer']))
  var count = 0
  var mods = Process.enumerateModules()
  for (var m = 0; m < mods.length; m++) {
    var mod = mods[m]
    var flutter = /flutter/i.test(mod.name)
    if (!flutter && !/ssl|boring|cronet|conscrypt/i.test(mod.name)) continue
    ;['SSL_CTX_set_custom_verify', 'SSL_set_custom_verify'].forEach(function (name) {
      if (tlsCustomVerify(tlsSymbol(mod, name))) count++
    })
    // Flutter's statically linked BoringSSL crashed when more than the custom-verify callback was patched.
    if (flutter) continue
    ;['SSL_CTX_set_verify', 'SSL_set_verify'].forEach(function (name) {
      if (tlsVerifyNone(tlsSymbol(mod, name))) count++
    })
    if (tlsReturn(tlsSymbol(mod, 'SSL_get_verify_result'), 0)) count++
    if (tlsReturn(tlsSymbol(mod, 'X509_verify_cert'), 1)) count++
  }
  return count
}


function currentPackage() {
  try {
    var thread = Java.use('android.app.ActivityThread').currentActivityThread()
    if (thread === null) return ''
    var bound = thread.mBoundApplication.value
    if (bound === null) return ''
    var name = bound.processName.value
    return name ? String(name) : ''
  } catch (e) {
    return ''
  }
}

/** System and pool processes get no hooks. An unknown name is not hooked either. */
function skipPackage(pkg) {
  if (!pkg) return true
  if (pkg === 'android' || /^(zygote64|zygote|usap64|usap|webview_zygote|app_zygote)$/.test(pkg)) return true
  if (pkg.indexOf('com.android.') === 0) return true
  if (pkg.indexOf('com.google.android.gms') === 0) return true
  if (pkg.indexOf('com.google.android.gsf') === 0) return true
  if (pkg.indexOf('com.google.android.webview') === 0) return true
  if (pkg.indexOf('com.google.android.ext.') === 0) return true
  if (/^com\.google\.android\.(inputmethod\.|apps\.nexuslauncher|permissioncontroller|packageinstaller)/.test(pkg)) return true
  return false
}

/** App uids are 10000-19999 within a user. Isolated processes (99000+) are not apps. */
function isAppUid(uid) {
  var appId = uid % 100000
  return appId >= 10000 && appId <= 19999
}

var hooksInstalled = false
var wantNative = false
var running = false
var nativeDone = false

function runNative() {
  if (nativeDone || !wantNative || !running) return
  nativeDone = true
  try { hookNative() } catch (e) { sgLog('warn', 'native hooks failed: ' + e) }
  // Bundled TLS libraries are scanned a few times instead of hooking dlopen: patching the
  // loader while the render thread set up EGL crashed apps in egl_display_t::initialize.
  // The first scan waits for the first frame for the same reason.
  ;[1500, 5000, 15000].forEach(function (delay) {
    setTimeout(function () {
      try {
        var bundled = scanTlsModules()
        if (bundled) sgLog('info', 'unpinned ' + bundled + ' functions in bundled TLS libraries')
      } catch (e) { sgLog('warn', 'bundled TLS hooks failed: ' + e) }
    }, delay)
  })
}

/* --- PairIP Java checks (clean-room hooks of observed behavior) ---
 * Apps with PairIP's licence client call these Java methods before an activity runs.
 * Each class is hooked only when the app actually carries it; missing classes are skipped
 * silently, and nothing here depends on VMRunner being present. The native
 * libpairipcore.so checks are masked by the native filter above, not by this Java layer. */

function hookPairipMethods(className, methods) {
  var C
  try { C = Java.use(className) } catch (e) { return false }
  for (var i = 0; i < methods.length; i++) {
    var name = methods[i][0]
    var action = methods[i][1]
    try {
      C[name].overloads.forEach(function (ov) {
        try {
          if (action === 'true') ov.implementation = function () { return true }
          else if (action === 'null') ov.implementation = function () { return null }
          else ov.implementation = function () {}
        } catch (e) {}
      })
    } catch (e) {}
  }
  return true
}

function hookPairipLicenseState() {
  try {
    var state = Java.use('com.pairip.licensecheck.LicenseClient$LicenseCheckState')
    var client = Java.use('com.pairip.licensecheck.LicenseClient')
    client.licenseCheckState.value = state.FULL_CHECK_OK.value
    return true
  } catch (e) {
    return false
  }
}

function installPairipHooks() {
  var hooked = 0
  if (hookPairipMethods('com.pairip.SignatureCheck', [
    ['verifyIntegrity', 'noop'],
    ['verifySignatureMatches', 'true'],
  ])) hooked++
  if (hookPairipMethods('com.pairip.licensecheck.LicenseClient', [
    ['initializeLicenseCheck', 'noop'],
    ['performLocalInstallerCheck', 'true'],
  ])) hooked++
  if (hookPairipLicenseState()) hooked++
  if (hookPairipMethods('com.pairip.licensecheck3.LicenseClientV3', [
    ['processResponse', 'noop'],
  ])) hooked++
  var activityMethods = [
    ['closeApp', 'noop'],
    ['exitApp', 'noop'],
    ['showErrorDialog', 'noop'],
    ['showPaywallAndCloseApp', 'noop'],
    ['logAndShowErrorDialog', 'noop'],
  ]
  if (hookPairipMethods('com.pairip.licensecheck.LicenseActivity', activityMethods)) hooked++
  if (hookPairipMethods('com.pairip.licensecheck3.LicenseActivity', activityMethods)) hooked++
  if (hookPairipMethods('com.pairip.licensecheck.LicenseResponseHelper', [
    ['validateResponse', 'noop'],
    ['verifySignature', 'noop'],
    ['getRepeatedCheckMetadata', 'null'],
  ])) hooked++
  if (hookPairipMethods('com.pairip.licensecheck.ResponseValidator', [
    ['validateResponse', 'noop'],
    ['verifySignature', 'noop'],
  ])) hooked++
  if (hookPairipMethods('com.pairip.licensecheck3.ResponseValidator', [
    ['validateResponse', 'noop'],
    ['verifySignature', 'noop'],
  ])) hooked++
  return hooked
}

function installJavaHooks(hint, attempt) {
  if (hooksInstalled) return
  var uid = Number(Java.use('android.os.Process').myUid())
  if (!isAppUid(uid)) return
  var pkg = hint || currentPackage()
  if (!pkg && attempt < 30) {
    // The app is not bound yet. Check again shortly, outside this Java.perform.
    setTimeout(function () { queueJava(function () { installJavaHooks(hint, attempt + 1) }) }, 100)
    return
  }
  if (skipPackage(pkg)) return
  hooksInstalled = true
  sgLog('info', 'sideglass hooks loaded')
  send({ sg: 'hooked', pkg: pkg, pid: Process.id })

  var pairipClasses = installPairipHooks()
  if (pairipClasses > 0) sgLog('info', 'PairIP Java hooks active')

  sgTry('Build spoof', function () {
      var Build = Java.use('android.os.Build')
      for (var field in BUILD_SPOOF) Build[field].value = BUILD_SPOOF[field]
      ;['FINGERPRINT', 'ID', 'DISPLAY'].forEach(function (field) {
        try {
          if (EMU_VALUE.test(String(Build[field].value))) Build[field].value = ''
        } catch (e) {}
      })
    })

    sgTry('SystemProperties sanitize', function () {
      var SP = Java.use('android.os.SystemProperties')
      SP.get.overload('java.lang.String').implementation = function (key) {
        return sanitizeProp(key, this.get(key))
      }
      SP.get.overload('java.lang.String', 'java.lang.String').implementation = function (key, def) {
        return sanitizeProp(key, this.get(key, def))
      }
      SP.getBoolean.overload('java.lang.String', 'boolean').implementation = function (key, def) {
        var k = String(key)
        if (/qemu|goldfish|ranchu/i.test(k)) return false
        if (k === 'ro.debuggable') return false
        return this.getBoolean(key, def)
      }
    })

    sgTry('File.exists hide artifacts', function () {
      var F = Java.use('java.io.File')
      F.exists.implementation = function () {
        var p = this.getAbsolutePath()
        if (p !== null && HIDE_PATH.test(String(p))) return false
        return this.exists()
      }
    })

    sgTry('Runtime.exec hide su probes', function () {
      var RT = Java.use('java.lang.Runtime')
      var IOE = Java.use('java.io.IOException')
      var hook = function () {
        if (isRootProbe(probeText(arguments[0]))) throw IOE.$new('su: not found')
        return this.exec.apply(this, arguments)
      }
      RT.exec.overload('java.lang.String').implementation = hook
      RT.exec.overload('[Ljava.lang.String;').implementation = hook
      RT.exec.overload('java.lang.String', '[Ljava.lang.String;').implementation = hook
      RT.exec.overload('[Ljava.lang.String;', '[Ljava.lang.String;').implementation = hook
    })

    sgTry('PackageManager hide root apps', function () {
      var PM = Java.use('android.app.ApplicationPackageManager')
      var NNE = Java.use('android.content.pm.PackageManager$NameNotFoundException')
      var deny = function (name) { if (HIDE_PKGS.indexOf(String(name)) >= 0) throw NNE.$new(String(name)) }
      PM.getPackageInfo.overload('java.lang.String', 'int').implementation = function (name, flags) {
        deny(name)
        return this.getPackageInfo(name, flags)
      }
      PM.getPackageInfo.overload('java.lang.String', 'android.content.pm.PackageManager$PackageInfoFlags').implementation = function (name, flags) {
        deny(name)
        return this.getPackageInfo(name, flags)
      }
      var PkgInfo = Java.use('android.content.pm.PackageInfo')
      var AppInfo = Java.use('android.content.pm.ApplicationInfo')
      function installedName(item) {
        try {
          var info = Java.cast(item, PkgInfo)
          var name = info.packageName.value !== undefined ? info.packageName.value : info.packageName
          return String(name)
        } catch (e) {}
        try {
          var app = Java.cast(item, AppInfo)
          var appName = app.packageName.value !== undefined ? app.packageName.value : app.packageName
          return String(appName)
        } catch (e) {}
        return ''
      }
      function filterInstalled(list) {
        if (list === null) return list
        var out = Java.use('java.util.ArrayList').$new()
        var it = list.iterator()
        while (it.hasNext()) {
          var item = it.next()
          if (HIDE_PKGS.indexOf(installedName(item)) === -1) out.add(item)
        }
        return out
      }
      // this.method() inside an implementation calls the original. A computed this[name]() recurses.
      function hookList(method, sig) {
        try {
          PM[method].overload(sig).implementation = function (flags) {
            var list = method === 'getInstalledPackages' ? this.getInstalledPackages(flags) : this.getInstalledApplications(flags)
            try { return filterInstalled(list) } catch (e) { return list }
          }
        } catch (e) {}
      }
      hookList('getInstalledPackages', 'int')
      hookList('getInstalledPackages', 'android.content.pm.PackageManager$PackageInfoFlags')
      hookList('getInstalledApplications', 'int')
      hookList('getInstalledApplications', 'android.content.pm.PackageManager$ApplicationInfoFlags')
    })

    sgTry('Permissive TrustManager', function () {
      var X509TM = Java.use('javax.net.ssl.X509TrustManager')
      globalThis.sgPermissiveTM = Java.registerClass({
        name: 'sg.PermissiveTrustManager',
        implements: [X509TM],
        methods: {
          checkClientTrusted: function (chain, authType) {},
          checkServerTrusted: function (chain, authType) {},
          getAcceptedIssuers: function () { return Java.array('java.security.cert.X509Certificate', []) },
        },
      })
    })

    sgTry('SSLContext.init permissive', function () {
      var SC = Java.use('javax.net.ssl.SSLContext')
      var X509TM = Java.use('javax.net.ssl.X509TrustManager')
      SC.init.overload('[Ljavax.net.ssl.KeyManager;', '[Ljavax.net.ssl.TrustManager;', 'java.security.SecureRandom').implementation = function (km, tm, sr) {
        if (tm !== null && globalThis.sgPermissiveTM !== undefined) {
          for (var i = 0; i < tm.length; i++) {
            try { Java.cast(tm[i], X509TM); tm[i] = globalThis.sgPermissiveTM.$new() } catch (e) {}
          }
        }
        return this.init(km, tm, sr)
      }
    })

    function peerList(chain) {
      if (chain === null) return Java.use('java.util.ArrayList').$new()
      return Java.use('java.util.Arrays').asList(chain)
    }
    function overload(method, sig) {
      if (sig.length === 2) return method.overload(sig[0], sig[1])
      return method.overload(sig[0], sig[1], sig[2])
    }
    function voidServer(className, sig) {
      sgTry(className + ' void ' + sig.join(','), function () {
        overload(Java.use(className).checkServerTrusted, sig).implementation = function () {}
      })
    }
    function listServer(className, sig) {
      sgTry(className + ' list ' + sig.join(','), function () {
        overload(Java.use(className).checkServerTrusted, sig).implementation = function (chain) { return peerList(chain) }
      })
    }
    var CERTS = '[Ljava.security.cert.X509Certificate;'
    var STR = 'java.lang.String'
    var SOCKET = 'java.net.Socket'
    var ENGINE = 'javax.net.ssl.SSLEngine'
    ;['com.android.org.conscrypt.TrustManagerImpl', 'android.security.net.config.NetworkSecurityTrustManager', 'android.security.net.config.RootTrustManager'].forEach(function (className) {
      voidServer(className, [CERTS, STR])
      voidServer(className, [CERTS, STR, SOCKET])
      voidServer(className, [CERTS, STR, ENGINE])
      listServer(className, [CERTS, STR, STR])
    })
    function trustedChain(sig) {
      sgTry('getTrustedChainForServer ' + sig.join(','), function () {
        var method = Java.use('com.android.org.conscrypt.TrustManagerImpl').getTrustedChainForServer
        overload(method, sig).implementation = function (chain) { return peerList(chain) }
      })
    }
    trustedChain([CERTS, STR, SOCKET])
    trustedChain([CERTS, STR, ENGINE])
    sgTry('NetworkSecurityTrustManager checkPins', function () {
      Java.use('android.security.net.config.NetworkSecurityTrustManager').checkPins.overload('java.util.List').implementation = function () {}
    })

    sgTry('X509TrustManagerExtensions bypass', function () {
      var X = Java.use('android.net.http.X509TrustManagerExtensions')
      var Arrays = Java.use('java.util.Arrays')
      X.checkServerTrusted.overload('[Ljava.security.cert.X509Certificate;', 'java.lang.String', 'java.lang.String').implementation = function (chain, authType, host) {
        return Arrays.asList(chain)
      }
    })

    sgTry('OkHttp CertificatePinner bypass', function () {
      var CP = Java.use('okhttp3.CertificatePinner')
      CP.check.overloads.forEach(function (ov) { ov.implementation = function () {} })
    })

    sgTry('OkHttp check$okhttp bypass', function () {
      var CP = Java.use('okhttp3.CertificatePinner')
      CP['check$okhttp'].overloads.forEach(function (ov) { ov.implementation = function () {} })
    })

    sgTry('OkHostnameVerifier bypass', function () {
      var V = Java.use('okhttp3.internal.tls.OkHostnameVerifier')
      V.verify.overloads.forEach(function (ov) { ov.implementation = function () { return true } })
    })

    sgTry('WebViewClient SSL proceed', function () {
      var W = Java.use('android.webkit.WebViewClient')
      W.onReceivedSslError.implementation = function (view, handler, error) { handler.proceed() }
    })

    // FLAG_SECURE (0x2000) blanks the app in every screen capture, so the mirror shows black.
    sgTry('FLAG_SECURE off', function () {
      var SECURE = 0x2000
      var W = Java.use('android.view.Window')
      W.setFlags.implementation = function (flags, mask) { return this.setFlags(flags & ~SECURE, mask) }
      W.addFlags.implementation = function (flags) { return this.addFlags(flags & ~SECURE) }
    })

    sgTry('SurfaceView secure off', function () {
      var SV = Java.use('android.view.SurfaceView')
      SV.setSecure.implementation = function (on) { return this.setSecure(false) }
    })

  scanForVerdictClasses()
  setTimeout(scanForVerdictClasses, 4000)
  setTimeout(scanForVerdictClasses, 12000)
  // Native verify hooks wait until the process is running. Patching them before
  // resume crashed Flutter's raster thread while it loaded the emulator GLES driver.
  wantNative = true
  runNative()
}

function queueJava(fn) {
  try {
    Java.perform(fn)
  } catch (e) {
    sgLog('warn', String(e))
  }
}

// Nothing runs at load. The host calls prepare({ pkg, running }): before resume for a
// Frida spawn (then started() right after resume), after resume for a process forked
// from zygote (an icon tap). Calling Java.perform while a zygote child is still paused
// deadlocks the VM.
rpc.exports = {
  prepare: function (options) {
    var pkg = options && options.pkg ? String(options.pkg) : ''
    if (options && options.running) running = true
    // Spawn is still paused here, so this lands before the app loads native libraries.
    // A zygote child is already running; the filter still does not hook read().
    if (!skipPackage(pkg)) {
      mapsWanted = true
      installMapsFilter(!!(options && options.running))
    }
    if (typeof Java === 'undefined' || !Java.available) {
      if (skipPackage(pkg)) return true
      sgLog('warn', 'no Java runtime; only native hooks applied')
      wantNative = true
      runNative()
      return true
    }
    queueJava(function () { installJavaHooks(pkg, 0) })
    return true
  },
  started: function () {
    running = true
    if (mapsWanted) installMapsFilter(true)
    runNative()
    return true
  },
}
`
