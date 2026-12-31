import { parseArgs } from 'node:util'
import { z } from 'zod'
import { MoveError, type MoveOptions, moveToSigner } from './move-to-signer.ts'

/** Moves the wallets of a server without a signer to one with it, see "Wallets from before" in docs/docker.md. */

const zSecret = z.string().min(32, 'It has at least 32 characters')

/** Whether something answers there that is a server of ours. It can't see one that listens somewhere else. */
async function isRunning(url: string, path: string): Promise<boolean> {
  try {
    const response = await fetch(new URL(path, url), { signal: AbortSignal.timeout(3000) })
    return typeof ((await response.json()) as { status?: unknown }).status === 'string'
  } catch {
    return false
  }
}

/** Without anything that a query was run with. */
function reasonOf(error: unknown): string {
  if (error instanceof MoveError) return error.message
  let current = error
  while (current instanceof Error) {
    // Those of SQLite only have the names of tables and columns
    if (String((current as { code?: unknown }).code).startsWith('SQLITE_')) return current.message
    current = current.cause
  }
  return `Unexpected ${error instanceof Error ? error.name : 'error'}`
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { move: { type: 'boolean', default: false } } })
  const { data: env, error } = z
    .object({
      DATABASE_URL: z.string().default('file:wallet.db'),
      SIGNER_DATABASE_URL: z.string().default('file:signer.db'),
      // The names that they have in the `.env` of compose.yaml. An empty one is the same as none
      WALLET_KEY_ENCRYPTION_SECRET: z.preprocess((value) => value || undefined, zSecret.optional()),
      SIGNER_KEY_ENCRYPTION_SECRET: zSecret,
      WALLET_URL: z.url().default('http://localhost:3000'),
      SIGNER_URL: z.url().default('http://localhost:3001'),
    })
    .safeParse(process.env)
  if (error) throw new MoveError(`The settings are not valid:\n${z.prettifyError(error)}`)

  if ((await isRunning(env.WALLET_URL, '/api/health/live')) || (await isRunning(env.SIGNER_URL, '/health'))) {
    throw new MoveError('The wallet or the signer is running. Stop both first')
  }
  const options: MoveOptions = {
    walletUrl: env.DATABASE_URL,
    signerUrl: env.SIGNER_DATABASE_URL,
    walletSecret: env.WALLET_KEY_ENCRYPTION_SECRET,
    signerSecret: env.SIGNER_KEY_ENCRYPTION_SECRET,
    move: values.move,
  }
  const { users, passkeys, keys, refusedPasskeys } = await moveToSigner(options)

  console.log(values.move ? 'Moved to the signer:' : 'This would be moved to the signer:')
  for (const [name, { found, missing }] of Object.entries({ users, passkeys, keys })) {
    console.log(`  ${name}: ${missing}${found > missing ? ` of ${found}, as it has the others or refuses them` : ''}`)
  }
  if (refusedPasskeys > 0) {
    console.log(
      `${refusedPasskeys} passkeys were added after their users were moved. The signer doesn't get them, so they can't confirm.`
    )
  }
  console.log(
    values.move
      ? 'Done. The wallet has no keys of credentials any more, and can start with SIGNER_URL.'
      : 'Nothing was changed. Stop the wallet and the signer, back up both databases, and then run it again with --move.'
  )
}

try {
  await main()
} catch (error) {
  console.error(reasonOf(error))
  process.exitCode = 1
}
