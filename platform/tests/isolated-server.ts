import { copyFileSync, mkdirSync, readdirSync, symlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'

const project = resolve(import.meta.dirname, '..')

// Both integration suites build their own application tree. Copy source only.
// The test server intercepts telephony imports and cannot access the SIP lab.
function copySources(source: string, target: string) {
  mkdirSync(target, { recursive: true })
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const { name } = entry
    if (entry.isDirectory() && /^[a-z][a-z-]*$/.test(name)) {
      copySources(join(source, name), join(target, name))
    }
    if (!entry.isFile() || !name.endsWith('.ts') || name === 'telephony.ts') continue
    copyFileSync(join(source, name), join(target, name))
  }
}

export function copyTestServer(target: string) {
  const root = resolve(target, '..')
  copySources(join(project, 'server'), join(target, 'server'))
  copySources(join(project, 'language'), join(target, 'language'))
  for (const file of ['package.json', 'shared.ts', 'work-plan.ts', 'contact-state.ts', 'field-roles.ts', 'field-rules.ts', 'voice-statistics.ts',
    'server/procurement.json', 'server/procurement-style.json', 'server/giga-style.json']) {
    copyFileSync(join(project, file), join(target, file))
  }
  const voice = join(root, 'sip-lab/voice')
  mkdirSync(voice, { recursive: true })
  for (const name of ['intro-state.ts', 'repair.ts', 'recording-holes.ts', 'relay.ts']) {
    copyFileSync(join(project, '../sip-lab/voice', name), join(voice, name))
  }
  // Both source trees use the same ws dependency. No lab runtime or
  // telephony adapter is mounted into the isolated HTTP application.
  symlinkSync(join(project, 'node_modules'), join(root, 'node_modules'), 'dir')
}
