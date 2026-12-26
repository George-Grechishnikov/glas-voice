import { useState, type ClipboardEvent } from 'react'
import { ArrowRight, ChevronRight, FileText, Plus, Scissors, Undo2 } from 'lucide-react'
import { fieldRole } from '../field-roles.ts'
import { editorLimits, replaced } from './editor-model.ts'
import { insertBlock, moveBlock, parseBlocks, removeBlock, serializeBlocks, type ScriptBlock } from './script-blocks.ts'
import { EditorControls, focusEditor, type EditorProps } from './EditorControls.tsx'
import { uid } from './ui.tsx'

const max = editorLimits.instructions
const blockKey = (id: string) => 'script-block-' + id

function Instructions({ value, change }: { value: string, change: (text: string) => void }) {
  const [plain, setPlain] = useState(false)
  const [selected, select] = useState<string | null>('part-0')
  const [message, warn] = useState('')
  const [draft, setDraft] = useState<{ blocks: ScriptBlock[], previous?: ScriptBlock[] }>()
  // Keep ids and caret stable while typing, but honour an external version restore.
  const local = draft && serializeBlocks(draft.blocks) === value ? draft : undefined
  const blocks = local?.blocks ?? parseBlocks(value)

  function error(text: string) {
    warn(text)
    requestAnimationFrame(() => document.getElementById('script-alert')?.scrollIntoView({ block: 'nearest' }))
  }
  function write(next: ScriptBlock[], focus?: string, previous?: ScriptBlock[]) {
    const text = serializeBlocks(next)
    if (text.length > max) {
      error('Для этого изменения нужно сократить текст на ' + (text.length - max) + ' знаков.')
      return
    }
    warn('')
    setDraft({ blocks: next, previous })
    change(text)
    if (focus) {
      select(focus)
      focusEditor(blockKey(focus))
    }
  }
  function insert(after: number, text = '') {
    const id = uid('part')
    write(insertBlock(blocks, after, id, text), id, blocks)
  }
  function split(index: number) {
    const block = blocks[index]
    const editor = document.getElementById(blockKey(block.id))?.querySelector('textarea')
    const offset = editor?.selectionStart ?? 0
    if (!editor || offset <= 0 || offset >= editor.value.length) {
      error('Поставьте курсор в тексте перед началом нового блока.')
      return
    }
    const id = uid('part')
    const next = replaced(blocks, block.id, { text: editor.value.slice(0, offset) })
    write(insertBlock(next, index, id, editor.value.slice(offset)), id, blocks)
  }
  function remove(index: number) {
    if (blocks[index].text.trim() && !confirm('Удалить блок ' + (index + 1) + ' из сценария?')) return
    const next = removeBlock(blocks, index)
    write(next, next[Math.min(index, next.length - 1)].id, blocks)
  }
  function checkPaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const { selectionStart, selectionEnd } = event.currentTarget
    const over = value.length - (selectionEnd - selectionStart) + event.clipboardData.getData('text/plain').replace(/\r\n/gu, '\n').length - max
    if (over <= 0) return
    event.preventDefault()
    error('Текст не вставлен. Сократите его на ' + over + ' знаков, чтобы уложиться в лимит.')
  }
  function mode(raw: boolean) {
    if (plain === raw) return
    setPlain(raw)
    if (!raw) select('part-0')
    setDraft(undefined)
    warn('')
  }
  return <section className="instructions" aria-label="Инструкции для диалога">
    <div className="script-toolbar">
      <div className="tabs">
        <button type="button" className={plain ? '' : 'active'} aria-pressed={!plain} onClick={() => mode(false)}>Блоки</button>
        <button type="button" className={plain ? 'active' : ''} aria-pressed={plain} onClick={() => mode(true)}>Весь текст</button>
      </div>
      <small>{value.length.toLocaleString('ru-RU')} / 12 000</small>
    </div>
    <p className="editor-note">{plain ? 'Пустая строка разделяет блоки сценария.' :
      'Каждый блок — отдельный шаг. Весь текст сохраняется по порядку.'}</p>
    {!plain && blocks.length > 5 && <select aria-label="Перейти к блоку" value=""
      onChange={event => {
        select(event.target.value)
        focusEditor(blockKey(event.target.value))
      }}>
      <option value="" disabled>Перейти к блоку · {blocks.length}</option>
      {blocks.map((b, i) => <option key={b.id} value={b.id}>{i + 1}. {b.text.trim().split('\n')[0].slice(0, 90) || 'Новый блок'}</option>)}
    </select>}
    {message && <p role="alert" id="script-alert" className="editor-issue">{message}</p>}
    {plain ? <textarea id="voice-instructions" aria-label="Инструкции для диалога" rows={11} value={value}
      maxLength={max} onPaste={checkPaste} placeholder="Как начать разговор, что уточнить и когда остановиться?"
      onChange={e => { warn(''); change(e.target.value) }} /> :
      blocks.map((block, i) => {
        const open = selected === block.id
        const title = block.text.trim().split(/\r?\n/u)[0]
        return <div className="script-block" data-open={open} data-single={blocks.length === 1} id={blockKey(block.id)} key={block.id}>
          <div className="script-block-title">
            <button type="button" aria-expanded={open} onClick={() => {
              select(open ? null : block.id)
              if (!open) focusEditor(blockKey(block.id))
            }}>
              <span className="draft-index">{i + 1}</span>
              <span title={title}>{open && title.length > 55 ? 'Текст блока' : title || 'Новый блок'}</span>
              <ChevronRight size={16} />
            </button>
            <EditorControls kind="блок" index={i} count={blocks.length} last={blocks.length === 1}
              move={step => write(moveBlock(blocks, i, i + step), block.id, blocks)}
              copy={() => insert(i, block.text)} remove={() => remove(i)} />
          </div>
          {open && <div className="script-block-body">
            <textarea aria-label={'Текст блока ' + (i + 1)} rows={4} onPaste={checkPaste}
              onKeyDown={event => {
                if (event.key === 'Escape') {
                  select(null)
                  document.getElementById(blockKey(block.id))?.querySelector('button')?.focus()
                }
              }}
              maxLength={max - value.length + block.text.length} value={block.text}
              placeholder="Что важно выяснить на этом шаге разговора?"
              onChange={e => write(replaced(blocks, block.id, { text: e.target.value }))} />
            <div className="block-links">
              <button type="button" onClick={() => split(i)} disabled={block.text.length < 2}><Scissors size={14} />Разделить у курсора</button>
              <button type="button" onClick={() => insert(i)}><Plus size={14} />Вставить ниже</button>
            </div>
          </div>}
        </div>
      })}
    {!plain && <div className="script-toolbar">
      <button type="button" className="btn small" onClick={() => insert(blocks.length - 1)}><Plus />Добавить блок</button>
      {local?.previous && <button type="button" className="draft-link" onClick={() => {
        const previous = local.previous!
        write(previous, previous.find(b => b.id === selected)?.id ?? previous[0].id)
      }}><Undo2 size={15} />Отменить</button>}
    </div>}
  </section>
}

export function ScriptEditor({ config: c, change, next }: EditorProps & { next: () => void }) {
  const standard = c.manager.includes('Агроцентр') || c.fields.some(f => fieldRole(f) === 'buyer_quote_request')
  return <div className="stack script-pane">
    <div className="block-head"><h2>Сценарий разговора</h2></div>
    <div className="form-grid">
      <label className="field"><span>Название кампании</span>
        <input value={c.name} maxLength={100} onChange={e => change({ name: e.target.value })} /></label>
      <label className="field"><span>Роль менеджера</span>
        <input value={c.manager} maxLength={150} onChange={e => change({ manager: e.target.value })} /></label>
    </div>
    <label className="field"><span>Цель звонка</span>
      <textarea rows={2} maxLength={2000} value={c.goal} placeholder="Какой результат нужно получить?"
        onChange={e => change({ goal: e.target.value })} /></label>
    {standard && <div className="script-compatibility"><FileText size={16} />
      <p>Чтобы сохранить проверку адресата и подбор примеров стандартного сценария «Агроцентр», оставьте исходный текст и назначения основных полей.</p></div>}
    <Instructions value={c.instructions} change={instructions => change({ instructions })} />
    <div className="end"><button className="btn small" onClick={next}>Настроить поля <ArrowRight size={15} /></button></div>
  </div>
}
