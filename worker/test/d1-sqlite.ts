import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { d1Store, type D1Database, type Store } from '../src/store'

/**
 * The slice of the D1 binding Drizzle uses, on node:sqlite, so tests run the real store and the
 * real migrations under `tsx --test` without workerd. `wrangler dev` uses a local D1 instead.
 */
class Statement {
  constructor(
    private readonly db: DatabaseSync,
    readonly query: string,
    private readonly params: SQLInputValue[] = [],
    private readonly delayMs = 0,
  ) {}

  /** Real D1 is a network round trip away. A delay lets two requests interleave between statements. */
  private async wait(): Promise<void> {
    if (this.delayMs) await new Promise((resolve) => setTimeout(resolve, this.delayMs))
  }

  bind(...params: unknown[]): Statement {
    return new Statement(this.db, this.query, params.map((value) => (typeof value === 'boolean' ? Number(value) : (value ?? null)) as SQLInputValue), this.delayMs)
  }

  async all() {
    await this.wait()
    return { results: this.db.prepare(this.query).all(...this.params), success: true, meta: {} }
  }

  async first(column?: string) {
    await this.wait()
    const row = this.db.prepare(this.query).get(...this.params) as Record<string, unknown> | undefined
    return row ? (column ? row[column] : row) : null
  }

  async run() {
    await this.wait()
    const statement = this.db.prepare(this.query)
    if (/\breturning\b/i.test(this.query)) return { results: statement.all(...this.params), success: true, meta: {} }
    const info = statement.run(...this.params)
    return { results: [], success: true, meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } }
  }

  async raw() {
    await this.wait()
    const statement = this.db.prepare(this.query)
    statement.setReturnArrays(true)
    return statement.all(...this.params) as unknown as unknown[][]
  }
}

export class SqliteD1 implements D1Database {
  readonly db: DatabaseSync

  /** `delayMs` waits before every statement, as a round trip to D1 would. */
  constructor(
    path = ':memory:',
    private readonly delayMs = 0,
  ) {
    this.db = new DatabaseSync(path)
  }

  prepare(query: string): Statement {
    return new Statement(this.db, query, [], this.delayMs)
  }

  /** Batches wait for each other, as D1 runs each one alone. */
  private batches: Promise<unknown> = Promise.resolve()

  /** D1 runs a batch as one transaction. */
  batch(statements: unknown[]): Promise<unknown[]> {
    const run = this.batches.then(() => this.runBatch(statements))
    this.batches = run.catch(() => undefined)
    return run
  }

  private async runBatch(statements: unknown[]): Promise<unknown[]> {
    this.db.exec('BEGIN')
    try {
      const out = []
      for (const statement of statements as Statement[]) out.push(/^\s*select\b/i.test(statement.query) ? await statement.all() : await statement.run())
      this.db.exec('COMMIT')
      return out
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /** Every file in worker/migrations, in order, as `wrangler d1 migrations apply` does. */
  migrate(): this {
    const dir = join(import.meta.dirname, '..', 'migrations')
    for (const file of readdirSync(dir).filter((name) => name.endsWith('.sql')).sort()) this.db.exec(readFileSync(join(dir, file), 'utf8'))
    return this
  }

  /** Every row of a table, for assertions. */
  rows(table: string): Record<string, unknown>[] {
    return this.db.prepare(`SELECT * FROM ${table}`).all() as Record<string, unknown>[]
  }

  close(): void {
    this.db.close()
  }
}

/** A migrated in-memory D1 and the store on it. */
export function testStore(path?: string, delayMs = 0): { d1: SqliteD1; store: Store } {
  const d1 = new SqliteD1(path, delayMs).migrate()
  return { d1, store: d1Store(d1) }
}
