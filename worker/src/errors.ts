/** A refusal the API can show as-is. `status` is the HTTP status. */
export class CloudError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'CloudError'
    this.status = status
    this.code = code
  }
}

export function isCloudError(error: unknown): error is CloudError {
  return error instanceof CloudError
}
