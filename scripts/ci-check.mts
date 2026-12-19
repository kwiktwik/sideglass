// CI regression check: judge a flow run against its baseline in Sideglass Cloud.
//   pnpm ci-check --snapshot out/v2/snapshot.json [--server https://sideglass.kwiktwik.com] [--update-baseline] [--no-comment]
// The token is a workspace API token in SIDEGLASS_API_TOKEN. Exit code 0 passed, 1 regression, 2 could not run.
// On a pull request (GITHUB_EVENT_PATH, GITHUB_TOKEN) the verdict is also posted as a comment.
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { runCiCheck } from '../src/main/ci-run'

const { values } = parseArgs({
  options: {
    snapshot: { type: 'string' },
    server: { type: 'string', default: process.env.SIDEGLASS_SERVER || 'https://sideglass.kwiktwik.com' },
    'update-baseline': { type: 'boolean', default: false },
    'no-comment': { type: 'boolean', default: false },
  },
})
const token = process.env.SIDEGLASS_API_TOKEN
if (!values.snapshot || !token) {
  console.error('Usage: SIDEGLASS_API_TOKEN=… ci-check --snapshot <snapshot.json> [--server <url>] [--update-baseline] [--no-comment]')
  process.exit(2)
}

function pullRequest() {
  const event = process.env.GITHUB_EVENT_PATH
  if (values['no-comment'] || !event || !process.env.GITHUB_TOKEN || !process.env.GITHUB_REPOSITORY || !existsSync(event)) return null
  const number = (JSON.parse(readFileSync(event, 'utf8')) as { pull_request?: { number?: number } }).pull_request?.number
  return number ? { repository: process.env.GITHUB_REPOSITORY, number, token: process.env.GITHUB_TOKEN } : null
}

const dir = dirname(values.snapshot)
const { exitCode, markdown } = await runCiCheck({
  server: values.server!,
  token,
  snapshotJson: readFileSync(values.snapshot, 'utf8'),
  shot: async (sha) => (existsSync(join(dir, `${sha}.png`)) ? readFileSync(join(dir, `${sha}.png`)) : null),
  updateBaseline: values['update-baseline']!,
  pullRequest: pullRequest(),
  fetch,
  log: (line) => console.log(line),
})
if (process.env.GITHUB_STEP_SUMMARY && markdown) (await import('node:fs')).appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown + '\n')
process.exit(exitCode)
