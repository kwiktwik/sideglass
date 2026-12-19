// CI regression check (P4-25, P4-26): run a named flow on a Sideglass Cloud phone with a build, and judge it against its baseline.
//   pnpm ci-check --apk app.apk --flow "Sign in" [--flow-file flows/sign-in.json] [--update-baseline] [--no-comment]
//   pnpm ci-check --snapshot out/v2/snapshot.json [--update-baseline] [--no-comment]   (a run a job recorded on its own device)
// The token is a workspace API token in SIDEGLASS_API_TOKEN; --server or SIDEGLASS_SERVER for another address.
// Exit code 0 passed, 1 regression, 2 could not run. On a pull request (GITHUB_EVENT_PATH, GITHUB_TOKEN) the verdict is
// also posted as a comment.
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { runCiCheck, runCiOnCloudPhone } from '../src/main/ci-run'

const { values } = parseArgs({
  options: {
    apk: { type: 'string' },
    flow: { type: 'string' },
    'flow-file': { type: 'string' },
    snapshot: { type: 'string' },
    server: { type: 'string', default: process.env.SIDEGLASS_SERVER || 'https://sideglass.kwiktwik.com' },
    'update-baseline': { type: 'boolean', default: false },
    'no-comment': { type: 'boolean', default: false },
  },
})
const token = process.env.SIDEGLASS_API_TOKEN
const onPhone = Boolean(values.apk || values.flow || values['flow-file'])
if (!token || (onPhone ? !values.apk || !values.flow || values.snapshot : !values.snapshot)) {
  console.error('Usage: SIDEGLASS_API_TOKEN=… ci-check --apk <app.apk> --flow <name> [--flow-file <flow.json>] [--server <url>] [--update-baseline] [--no-comment]')
  console.error('   or: SIDEGLASS_API_TOKEN=… ci-check --snapshot <snapshot.json> [--server <url>] [--update-baseline] [--no-comment]')
  process.exit(2)
}

function pullRequest() {
  const event = process.env.GITHUB_EVENT_PATH
  if (values['no-comment'] || !event || !process.env.GITHUB_TOKEN || !process.env.GITHUB_REPOSITORY || !existsSync(event)) return null
  const number = (JSON.parse(readFileSync(event, 'utf8')) as { pull_request?: { number?: number } }).pull_request?.number
  return number ? { repository: process.env.GITHUB_REPOSITORY, number, token: process.env.GITHUB_TOKEN } : null
}

const common = {
  server: values.server!,
  token,
  updateBaseline: values['update-baseline']!,
  pullRequest: pullRequest(),
  fetch,
  log: (line: string) => console.log(line),
}
const { exitCode, markdown } = onPhone
  ? await runCiOnCloudPhone({
      ...common,
      flowName: values.flow!,
      flowText: values['flow-file'] ? readFileSync(values['flow-file'], 'utf8') : undefined,
      apk: readFileSync(values.apk!),
    })
  : await runCiCheck({
      ...common,
      snapshotJson: readFileSync(values.snapshot!, 'utf8'),
      shot: async (sha) => {
        const file = join(dirname(values.snapshot!), `${sha}.png`)
        return existsSync(file) ? readFileSync(file) : null
      },
    })
if (process.env.GITHUB_STEP_SUMMARY && markdown) appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown + '\n')
process.exit(exitCode)
