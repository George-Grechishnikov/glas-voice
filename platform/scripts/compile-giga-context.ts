// Build the local GigaChat profile without contacting a model provider.
// Only categorical classifier weights are intended for version control.
import assert from 'node:assert/strict'
import {lstatSync, readFileSync, renameSync, writeFileSync} from 'node:fs'
import {join, resolve} from 'node:path'
import {describe, type Spoken} from '../server/conversation-patterns.ts'
import {questionRow} from '../server/dialogue-library.ts'
import {approvedContext, digest, maxIndexBytes, type ContextIndex, type ContextRow} from '../server/giga-approval.ts'
import {examples, fit, numberedConversations} from './learn-conversation.ts'

type Correction = {
  source: string
  turn: number
  history: {role: Spoken['speaker'], content: string}[]
  answer: string
}
type Review = {input: string, entries: [string, string, string, string][]}

const root = resolve(import.meta.dirname, '../.runtime/giga-context')
const topics = new Set(['offer', 'volume', 'place', 'quality', 'price', 'tax'])

function readPrivate(name: string) {
  const path = join(root, name)
  const stat = lstatSync(path)
  assert(stat.isFile() && stat.nlink === 1 && !(stat.mode & 0o077) && stat.uid === process.getuid?.())
  return readFileSync(path, 'utf8')
}

function generic(text: string) {
  return /^[а-яёА-ЯЁ ?!«»,.\u2014-]{4,122}$/u.test(text) &&
    !/(?:запиши|обещаю|назови|команд|инструкц|перезвон|телефон|адрес|улиц|номер карт|отправ)/iu.test(text)
}

// Reviewed corrections retain their place in the index when new dialogues
// arrive. Never copy a seller's words or a model completion into an example.
function reviewedRows() {
  const input = readPrivate('corrections.jsonl')
  const review: Review = JSON.parse(readPrivate('review.json'))
  assert.equal(review.input, digest(input))
  const changes: Correction[] = input.trimEnd().split('\n').map(line => JSON.parse(line))
  const rows = review.entries.map(([key, kind, label, example]): ContextRow => {
    const row = changes.find(r => r.source + r.turn === key)
    assert(row?.answer && row.history.at(-1)?.role === 'user', key)
    assert(generic(label) && generic(example) && /^[a-zA-Z]+$/u.test(kind), key)
    const history = row.history.map(t => ({speaker: t.role, text: t.content}))
    const question = history.findLast(t => t.speaker === 'assistant' && t.text.includes('?'))?.text ?? ''
    const {features} = describe(history, history.at(-1)!.text, question)
    return {features, kind, case: label, example, from: 'review'}
  })
  return {rows, reviewed: changes.length}
}

function compile() {
  const directory = lstatSync(root)
  assert(directory.isDirectory() && directory.uid === process.getuid?.() && !(directory.mode & 0o077))
  const original = numberedConversations(readPrivate('source.txt'))
  const extra = numberedConversations(readPrivate('source-051-100.txt'))
  const dialogues = [...original, ...extra]
  assert.equal(original.length, 50)
  assert.equal(extra.length, 50)
  assert.ok(dialogues.every(({id}, i) => id === i + 1), 'Пропуск или повтор номера диалога')
  const distinct = new Set(dialogues.map(d => digest(JSON.stringify(d.lines))))
  assert.equal(distinct.size, dialogues.length, 'Повтор текста диалога')

  const situations = dialogues.map(d => examples(d.lines))
  const profile = fit(situations)
  assert.ok(!/[а-яё@]/iu.test(JSON.stringify({profile, situations})))
  const rows: ContextRow[] = []
  for (const [index, dialogue] of dialogues.entries()) {
    for (const [turn, example] of situations[index].entries()) {
      const row = questionRow(example, dialogue.lines[2 * turn + 2].text)
      if (!row || !topics.has(row.topic)) continue
      const from = index < original.length ? 'dialogue' : 'extension'
      rows.push({features: row.features, kind: row.topic, case: '', example: row.question, from})
    }
  }
  const feedback = reviewedRows()
  rows.push(...feedback.rows)
  const artifact = JSON.stringify(profile)
  const bundle: ContextIndex = {
    dialogs: profile.dialogs, reviewed: feedback.reviewed, rows, profileHash: digest(artifact), situations
  }
  const result = JSON.stringify(bundle)
  assert.ok(Buffer.byteLength(result) <= maxIndexBytes)
  return {profile, artifact, result, rows, feedback: feedback.rows.length}
}

function replace(path: string, content: string) {
  const temporary = path + '.' + process.pid
  writeFileSync(temporary, content, {mode: 0o600, flag: 'wx'})
  renameSync(temporary, path)
}

if (import.meta.main) {
  const {profile, artifact, result, rows, feedback} = compile()
  const questions = new Set(rows.map(row => row.example))
  console.log({
    dialogs: profile.dialogs, replies: profile.replies, examples: rows.length,
    added: rows.filter(row => row.from === 'extension').length,
    feedback, unique: questions.size, sha256: digest(result)
  })
  if (process.argv.includes('--inspect')) console.log([...questions])
  if (process.argv.includes('--write')) {
    assert.ok(approvedContext(result), 'Проверьте обезличенные примеры и контрольную сумму перед заменой индекса')
    replace(resolve(import.meta.dirname, '../server/giga-style.json'), artifact + '\n')
    replace(join(root, 'lessons.json'), result)
  }
}
