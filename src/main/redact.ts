/** Header names whose values are credentials. */
const SECRET_HEADER = /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token|x-access-token)$/i

/** Query and JSON names whose values are credentials. */
const SECRET_NAME = /^(token|access_token|refresh_token|id_token|password|passwd|otp|code|api_key|apikey|authorization|phone|mobile|tel|email)$/i

const EMAIL = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi
const PHONE = /\+\d{10,15}\b/g
const BEARER = /\bBearer\s+[A-Za-z0-9._~+/-]+=*/g
const JSON_SECRET = /"(token|access_token|refresh_token|id_token|password|passwd|otp|api_key|apikey|authorization|phone|mobile|tel|email)"\s*:\s*"[^"]*"/gi

/** Replace credentials in a body or a URL. Structure stays; the values do not. */
export function redactText(text: string): string {
  return text.replace(BEARER, 'Bearer [redacted]').replace(EMAIL, '[email]').replace(PHONE, '[phone]').replace(JSON_SECRET, '"$1":"[redacted]"')
}

export function redactHeader(name: string, value: string): string {
  return SECRET_HEADER.test(name) ? '[redacted]' : redactText(value)
}

/** The same URL, with credential query values replaced. Other URLs come back unchanged apart from text redaction. */
export function redactUrl(raw: string): string {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return redactText(raw)
  }
  let secret = false
  for (const [name, value] of [...url.searchParams]) {
    if (SECRET_NAME.test(name) && value) {
      url.searchParams.set(name, '[redacted]')
      secret = true
    }
  }
  return redactText(secret ? url.toString() : raw)
}
