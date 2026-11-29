const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const NUMBER = /^\d+$/
const HEX = /^[0-9a-f]{16,}$/i
const MIXED = /^[A-Za-z0-9_-]{12,}$/

function isId(segment: string): boolean {
  return NUMBER.test(segment) || UUID.test(segment) || HEX.test(segment) || (MIXED.test(segment) && /\d/.test(segment) && /[A-Za-z]/.test(segment))
}

function singular(word: string): string {
  if (word.endsWith('ies') && word.length > 3) return `${word.slice(0, -3)}y`
  if (word.endsWith('s') && !word.endsWith('ss') && word.length > 1) return word.slice(0, -1)
  return word
}

/** `/users/123/posts/9` becomes `/users/{userId}/posts/{postId}`. The query string is not part of the path. */
export function templatePath(path: string): string {
  const pathname = path.split(/[?#]/)[0] || '/'
  const parts = pathname.split('/')
  const used = new Set<string>()
  return parts
    .map((segment, index) => {
      if (!segment || !isId(segment)) return segment
      const previous = [...parts.slice(0, index)].reverse().find((item) => item && !isId(item)) ?? ''
      let name = previous ? `${singular(previous).replace(/[^A-Za-z0-9_]/g, '')}Id` : 'id'
      if (!/^[A-Za-z]/.test(name)) name = 'id'
      let unique = name
      let n = 2
      while (used.has(unique)) unique = `${name}${n++}`
      used.add(unique)
      return `{${unique}}`
    })
    .join('/')
}
