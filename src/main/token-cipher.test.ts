import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { loadAccount, readAccount } from './account'
import { safeStorageCipher, type SafeStorageApi } from './token-cipher'

// A KDE-like safeStorage: sync and async use different keys, so the async call rejects sync ciphertext.
function kdeStorage(): SafeStorageApi & { asyncDecrypts: number } {
  return {
    asyncDecrypts: 0,
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (text) => Buffer.from(`async:${text}`),
    async decryptStringAsync(encrypted) {
      this.asyncDecrypts++
      const value = encrypted.toString()
      if (!value.startsWith('async:')) throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptStringAsync.')
      return { result: value.slice('async:'.length), shouldReEncrypt: false }
    },
    decryptString(encrypted) {
      const value = encrypted.toString()
      if (!value.startsWith('sync:')) throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptString.')
      return value.slice('sync:'.length)
    },
  }
}

function writeAccount(file: string, ciphertext: string): void {
  const account = { origin: 'https://cloud.test', email: 'kde@example.com', token: Buffer.from(ciphertext).toString('base64'), encrypted: true }
  writeFileSync(file, JSON.stringify(account), { mode: 0o600 })
}

function storedToken(file: string): string {
  return Buffer.from((JSON.parse(readFileSync(file, 'utf8')) as { token: string }).token, 'base64').toString()
}

test('a token saved with the sync API still signs in when the async decrypt rejects it, and is saved again with the async key', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sideglass-cipher-'))
  try {
    const file = join(dir, 'account.json')
    writeAccount(file, 'sync:sg_sess_old')
    const storage = kdeStorage()
    const cipher = safeStorageCipher(storage)

    const loaded = await loadAccount(file, cipher)
    assert.equal(loaded?.token, 'sg_sess_old')
    assert.equal(storedToken(file), 'async:sg_sess_old', 'the file is rewritten with encryptStringAsync')

    // The next read uses the async key directly.
    const before = storage.asyncDecrypts
    assert.equal((await loadAccount(file, cipher))?.token, 'sg_sess_old')
    assert.equal(storage.asyncDecrypts, before + 1)
    const account = await readAccount(file, cipher, (async () => { throw new Error('offline') }) as typeof fetch)
    assert.equal(account.signedIn, true)
    assert.equal(account.email, 'kde@example.com')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('shouldReEncrypt from the async decrypt saves the token again', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sideglass-cipher-'))
  try {
    const file = join(dir, 'account.json')
    writeAccount(file, 'old-key:sg_sess_rotated')
    const storage = kdeStorage()
    storage.decryptStringAsync = async (encrypted) => {
      const value = encrypted.toString()
      if (value.startsWith('old-key:')) return { result: value.slice('old-key:'.length), shouldReEncrypt: true }
      return { result: value.slice('async:'.length), shouldReEncrypt: false }
    }
    assert.equal((await loadAccount(file, safeStorageCipher(storage)))?.token, 'sg_sess_rotated')
    assert.equal(storedToken(file), 'async:sg_sess_rotated')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a token neither decrypt can read is treated as signed out, and the file is left alone', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sideglass-cipher-'))
  try {
    const file = join(dir, 'account.json')
    writeAccount(file, 'garbage')
    const cipher = safeStorageCipher(kdeStorage())
    await assert.rejects(() => cipher.decrypt(Buffer.from('garbage').toString('base64')), /decryptStringAsync/)
    assert.equal(await loadAccount(file, cipher), null)
    assert.equal(storedToken(file), 'garbage')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
