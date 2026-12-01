import type { TokenCipher } from './watcher'

/** The parts of Electron's safeStorage the token cipher uses. */
export interface SafeStorageApi {
  isAsyncEncryptionAvailable(): Promise<boolean>
  encryptStringAsync(text: string): Promise<Buffer>
  decryptStringAsync(encrypted: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }>
  /** Deprecated in Electron 45, kept to read tokens an older build saved with encryptString. */
  decryptString(encrypted: Buffer): string
}

/**
 * The account token cipher on Electron safeStorage, using the async calls.
 *
 * Tokens saved by older builds were written with the sync encryptString. On KDE the async call
 * cannot read them (the sync and async KWallet entries differ, electron/electron#55760), so a
 * rejected async decrypt falls back to the sync one once. Either way, a token read with an old or
 * rotated key comes back with `reEncrypt: true` so the caller saves it again with encryptStringAsync.
 * Only when both decrypts fail does this throw.
 */
export function safeStorageCipher(storage: SafeStorageApi): TokenCipher {
  return {
    available: () => storage.isAsyncEncryptionAvailable(),
    encrypt: async (text) => (await storage.encryptStringAsync(text)).toString('base64'),
    decrypt: async (stored) => {
      const bytes = Buffer.from(stored, 'base64')
      try {
        const { result, shouldReEncrypt } = await storage.decryptStringAsync(bytes)
        return { text: result, reEncrypt: shouldReEncrypt }
      } catch (asyncError) {
        try {
          return { text: storage.decryptString(bytes), reEncrypt: true }
        } catch {
          throw asyncError
        }
      }
    },
  }
}
