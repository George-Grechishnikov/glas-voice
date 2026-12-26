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

// HTML textareas expose LF offsets even if the saved script uses CRLF.
export function sourceOffset(source: string, offset: number) {
  let index = 0
  while (offset-- > 0 && index < source.length) {
    index += source.startsWith('\r\n', index) ? 2 : 1
  }
  return index
}

export function splitBlock(blocks: ScriptBlock[], index: number, offset: number, id: string) {
  const block = blocks[index]
  if (!block) return blocks
  const at = sourceOffset(block.text, offset)
  const left = block.text.slice(0, at), right = block.text.slice(at)
  if (!left.trim() || !right.trim()) return blocks
  return insertBlock(blocks, index, id, right).map(b => b.id === block.id ? { ...block, text: left } : b)
}

export function joinBlocks(blocks: ScriptBlock[], index: number) {
  const current = blocks[index], following = blocks[index + 1]
  if (!current || !following) return blocks
  const space = current.text && following.text && !/\s$/u.test(current.text) && !/^\s/u.test(following.text) ? ' ' : ''
  return blocks.toSpliced(index, 2, { ...current, text: current.text + space + following.text })
}

export function findInScript(blocks: ScriptBlock[], query: string) {
  const normal = (s: string) => s.replace(/\r\n?/gu, '\n').toLowerCase().replaceAll('ё', 'е')
  const needle = normal(query.trim())
  const hits: { id: string, start: number, end: number }[] = []
  if (needle) for (const block of blocks) {
    const text = normal(block.text)
    for (let start = text.indexOf(needle); start >= 0; start = text.indexOf(needle, start + needle.length))
      hits.push({ id: block.id, start, end: start + needle.length })
  }
  return hits
}
