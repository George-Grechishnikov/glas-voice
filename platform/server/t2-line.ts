import { spawn, execFile } from 'node:child_process'
import { constants, closeSync, existsSync, fstatSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'

// The HTTP API never accepts a number, user account, timeout or executable.
// One private grant is bound to a single campaign version and destination.
const grant = z.strictObject({
  id: z.uuid(), target: z.string().regex(/^\+79\d{9}$/),
  campaignId: z.uuid(), version: z.number().int().positive(),
  owner: z.number().int().min(1000).max(65533), expires: z.number().int().positive()
})
export type T2Grant = z.infer<typeof grant>
const path = process.env.GLAS_T2_GRANT
export const t2Enabled = path !== undefined

export function readT2Grant(file = path): T2Grant | undefined {
  if (!file || !isAbsolute(file)) return
  try {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const st = fstatSync(fd)
      if (!st.isFile() || st.uid !== process.getuid?.() || st.mode & 0o077 || st.size > 1024 || st.nlink !== 1) return
      const value = grant.parse(JSON.parse(readFileSync(fd, 'utf8')))
      if (value.expires > Date.now() && !existsSync(file + '.' + value.id + '.used')) return value
    } finally { closeSync(fd) }
  } catch { return }
}

export function sameGrant(a: T2Grant, b: T2Grant | undefined) {
  return !!b && a.id === b.id && a.target === b.target && a.campaignId === b.campaignId &&
    a.version === b.version && a.owner === b.owner && a.expires === b.expires
}

// Consume *before* handing off to D-Bus. An ambiguous timeout never retries.
export function claimT2(permit: T2Grant, callId: string, file = path) {
  if (!file || !sameGrant(permit, readT2Grant(file))) return false
  try {
    writeFileSync(file + '.' + permit.id + '.used', callId + '\n', { flag: 'wx', mode: 0o600 })
    return true
  } catch { return false }
}

function controller(owner: number, mode: '--status' | '--once') {
  return ['-n', '-H', '-u', '#' + owner, '--', '/bin/sh', '-c',
    'exec /usr/bin/python3 -I -u "$HOME/.local/share/glas-bluetooth-bridge/crm-t2.py" "$1"', 'glas-t2', mode]
}

export function startT2(owner: number) {
  return spawn('/usr/bin/sudo', controller(owner, '--once'), { stdio: ['pipe', 'pipe', 'ignore'] })
}

export async function inspectT2(owner: number) {
  try {
    const { stdout } = await promisify(execFile)('/usr/bin/sudo', controller(owner, '--status'), { timeout: 3200, maxBuffer: 1024 })
    return stdout.trim() === 'ready' ? 'ready' : 'offline'
  } catch (e) {
    return (e as { stdout?: string }).stdout?.trim() === 'busy' ? 'busy' : 'offline'
  }
}
