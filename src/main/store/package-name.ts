/** A Java package name: at least two dotted segments, each starting with a letter. */
export const isPackageName = (s: string) => /^[a-zA-Z][\w]*(\.[a-zA-Z_][\w]*)+$/.test(s)

/** "https://play.google.com/store/apps/details?id=com.foo&hl=en" or "market://details?id=com.foo" or "com.foo". */
export function packageFromPlayLink(input: string): string | null {
  const text = input.trim()
  if (isPackageName(text)) return text
  try {
    const url = new URL(text)
    const id = url.searchParams.get('id')
    return id && isPackageName(id) ? id : null
  } catch {
    return null
  }
}
