export type ScriptBlock = { id: string, before: string, text: string }

// No markup in the exported script. Store original blank lines separately so
// opening the editor or reordering paragraphs preserves spacing and CRLF.
export function parseBlocks(source: string): ScriptBlock[] {
  const parts = source.split(/(\r?\n(?:[ \t]*\r?\n)+)/u)
  const blocks: ScriptBlock[] = []
  for (let i = 0; i < parts.length; i += 2) {
    blocks.push({ id: 'part-' + i, text: parts[i], before: parts[i - 1] || '' })
  }
  return blocks
}

export function serializeBlocks(blocks: ScriptBlock[]) {
  return blocks.map(b => b.before + b.text).join('')
}

export function insertBlock(blocks: ScriptBlock[], index: number, id: string, text = '') {
  const before = serializeBlocks(blocks).includes('\r\n') ? '\r\n\r\n' : '\n\n'
  return blocks.toSpliced(index + 1, 0, { id, before, text })
}

export function moveBlock(blocks: ScriptBlock[], from: number, to: number) {
  if (!blocks[from] || !blocks[to]) return blocks
  const next = blocks.toSpliced(from, 1).toSpliced(to, 0, blocks[from])
  return next.map((b, index) => ({ ...b, before: blocks[index].before }))
}

export function removeBlock(blocks: ScriptBlock[], index: number) {
  if (blocks.length <= 1) return blocks
  const next = blocks.toSpliced(index, 1)
  if (index === 0) next[0] = { ...next[0], before: '' }
  return next
}
