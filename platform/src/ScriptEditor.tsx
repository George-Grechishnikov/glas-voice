import './script-editor.css'
import { useState, type ClipboardEvent } from 'react'
import { ArrowRight, ChevronDown, ChevronRight, Combine, FileText, Plus, Redo2, Scissors, Search, Undo2 } from 'lucide-react'
import { fieldRole } from '../field-roles.ts'
import { editorLimits, replaced } from './editor-model.ts'
import { insertBlock, joinBlocks, moveBlock, parseBlocks, removeBlock, serializeBlocks, splitBlock, type ScriptBlock } from './script-blocks.ts'
import { recordScript, startScript, stepScript, type ScriptHistory } from './script-history.ts'
import { EditorControls, focusEditor, type EditorProps } from './EditorControls.tsx'
import { ScriptSearch } from './ScriptSearch.tsx'
import { uid } from './ui.tsx'

const max = editorLimits.instructions
const blockKey = (id: string) => 'script-block-' + id
type Session = { session?: ScriptHistory, remember: (history: ScriptHistory) => void }

function Instructions({ value, change, session, remember }: Session & { value: string, change: (text: string) => void }) {
  const [plain, setPlain] = useState(false)
  const [search, setSearch] = useState(false)
  const [message, warn] = useState('')
  const history = session && serializeBlocks(session.current.blocks) === value ? session : startScript(value)
  const { blocks, selected } = history.current

  function select(id: string | null) {
    remember({ ...history, current: { blocks, selected: id }, typing: undefined })
  }
  function error(text: string) {
    warn(text)
    requestAnimationFrame(() => document.getElementById('script-alert')?.scrollIntoView({ block: 'nearest' }))
  }
  function apply(next: ScriptHistory, focus = true) {
    const text = serializeBlocks(next.current.blocks)
    if (text.length > max) {
      error('Для этого изменения нужно сократить текст на ' + (text.length - max) + ' знаков.')
      return
    }
    warn('')
    remember(next)
    change(text)
    if (focus && next.current.selected) focusEditor(plain ? 'full-script' : blockKey(next.current.selected))
  }
  function write(next: ScriptBlock[], id: string, typing?: string) {
    apply(recordScript(history, { blocks: next, selected: id }, typing), !typing)
  }
  function insert(after: number, text = '') {
    const id = uid('part')
    write(insertBlock(blocks, after, id, text), id)
  }
  function split(index: number) {
    const editor = document.getElementById(blockKey(blocks[index].id))?.querySelector('textarea')
    const id = uid('part')
    const next = splitBlock(blocks, index, editor?.selectionStart ?? 0, id)
    if (next === blocks) return error('Поставьте курсор в тексте перед началом нового блока.')
    write(next, id)
  }
  function remove(index: number) {
    if (blocks[index].text.trim() && !confirm('Удалить блок ' + (index + 1) + ' из сценария?')) return
    const next = removeBlock(blocks, index)
    write(next, next[Math.min(index, next.length - 1)].id)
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
    // A blank line entered inside a block is a real paragraph in the stored script.
    const next = parseBlocks(value)
    const index = Math.max(0, blocks.findIndex(b => b.id === selected))
    const active = !raw && next.length !== blocks.length
      ? { blocks: next, selected: next[Math.min(index, next.length - 1)].id }
      : { blocks, selected: selected ?? blocks[0].id }
    remember({ ...history, current: active, typing: undefined })
    warn('')
  }
  return <section className="instructions" aria-label="Инструкции для диалога">
    <div className="script-toolbar">
      <div className="tabs">
        <button type="button" className={plain ? '' : 'active'} aria-pressed={!plain} onClick={() => mode(false)}>Блоки</button>
        <button type="button" className={plain ? 'active' : ''} aria-pressed={plain} onClick={() => mode(true)}>Весь текст</button>
      </div>
      <div className="script-actions">
        <button type="button" aria-label="Отменить" title="Отменить правку сценария" disabled={!history.past.length}
          onClick={() => apply(stepScript(history, 'past'))}><Undo2 size={17}/></button>
        <button type="button" aria-label="Повторить" title="Повторить правку сценария" disabled={!history.future.length}
          onClick={() => apply(stepScript(history, 'future'))}><Redo2 size={17}/></button>
        <button type="button" aria-label="Найти в сценарии" title="Найти в сценарии" id="find-script" aria-expanded={search}
          onClick={() => setSearch(!search)}><Search size={17}/></button>
      </div>
    </div>
    {search && <ScriptSearch key={String(plain)} blocks={plain ? [{ id: 'full-script', before: '', text: value }] : blocks}
      show={hit => { if (!plain) select(hit.id) }}
      close={() => { setSearch(false); document.getElementById('find-script')?.focus() }}/>}
    {!plain && blocks.length > 5 && <select aria-label="Перейти к блоку" value=""
      onChange={event => {
        select(event.target.value)
        focusEditor(blockKey(event.target.value))
      }}>
      <option value="" disabled>Перейти к блоку · {blocks.length}</option>
      {blocks.map((b, i) => <option key={b.id} value={b.id}>{i + 1}. {b.text.trim().split('\n')[0].slice(0, 90) || 'Новый блок'}</option>)}
    </select>}
    {message && <p role="alert" id="script-alert" className="editor-issue">{message}</p>}
    {plain ? <div id="full-script">
      <p className="editor-note">Пустая строка разделяет блоки сценария.</p>
      <textarea id="voice-instructions" aria-label="Инструкции для диалога" rows={11} value={value}
        maxLength={max} onPaste={checkPaste} placeholder="Как начать разговор, что уточнить и когда остановиться?"
        onChange={e => write(parseBlocks(e.target.value), 'part-0', 'full')} />
    </div> :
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
              <span title={title}>{open && title.length > 55 ? 'Инструкция' : title || 'Новый блок'}</span>
              <ChevronRight size={16} />
            </button>
            <EditorControls kind="блок" index={i} count={blocks.length} last={blocks.length === 1}
              move={step => write(moveBlock(blocks, i, i + step), block.id)}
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
              onChange={e => write(replaced(blocks, block.id, { text: e.target.value }), block.id, block.id)} />
            <div className="block-links">
              <button type="button" onClick={() => split(i)} disabled={block.text.length < 2}><Scissors size={14} />Разделить у курсора</button>
              {i < blocks.length - 1 && <>
                <button type="button" onClick={() => write(joinBlocks(blocks, i), block.id)}><Combine size={14}/>Объединить со следующим</button>
                <button type="button" onClick={() => insert(i)}><Plus size={14} />Вставить ниже</button>
              </>}
            </div>
          </div>}
        </div>
      })}
    <div className="script-toolbar">
      {!plain && <button type="button" className="btn small" onClick={() => insert(blocks.length - 1)}><Plus />Добавить блок</button>}
      <small>{value.length.toLocaleString('ru-RU')} / {max.toLocaleString('ru-RU')}</small>
    </div>
  </section>
}

export function ScriptEditor({ config: c, change, next, ...session }: Session & EditorProps & { next: () => void }) {
  const standard = c.manager.includes('Агроцентр') || c.fields.some(f => fieldRole(f) === 'buyer_quote_request')
  const [expanded, expand] = useState(() => !c.manager.trim() || !c.goal.trim() || !c.name.trim())
  const missing = !c.manager.trim() || !c.goal.trim() || !c.name.trim()
  return <div className="stack script-pane">
    <div className="block-head"><h2>Сценарий разговора</h2></div>
    <section className="script-basics">
      <button type="button" aria-expanded={expanded} aria-controls="script-info" onClick={() => expand(!expanded)}>
        <svg className="script-signal" viewBox="0 0 44 44" aria-hidden="true">
          <path d="M6 20v4 M12 14v16 M18 6v32 M24 12v20 M30 17v10 M36 20v4" />
        </svg>
        <span className="script-purpose"><b>{expanded ? 'Название, роль и цель' : c.manager.trim() || 'Укажите роль менеджера'}</b>
          {!expanded && <small>{!c.name.trim() ? 'Укажите название кампании' : c.goal.trim() || 'Укажите цель звонка'}</small>}
        </span>
        <span>{expanded ? 'Свернуть' : missing ? 'Заполнить' : 'Изменить'}<ChevronDown size={16}/></span>
      </button>
      <div className="stack" id="script-info" hidden={!expanded}>
        <div className="form-grid">
          <label className="field"><span>Название кампании</span>
            <input value={c.name} maxLength={100} onChange={e => change({ name: e.target.value })} /></label>
          <label className="field"><span>Роль менеджера</span>
            <input value={c.manager} maxLength={150} onChange={e => change({ manager: e.target.value })} /></label>
        </div>
        <label className="field"><span>Цель звонка</span>
          <textarea rows={2} maxLength={2000} value={c.goal} placeholder="Какой результат нужно получить?"
            onChange={e => change({ goal: e.target.value })} /></label>
      </div>
    </section>
    {standard && <div className="script-compatibility"><FileText size={16} />
      <p>Чтобы сохранить проверку адресата и подбор примеров стандартного сценария «Агроцентр», оставьте исходный текст и назначения основных полей.</p></div>}
    <Instructions {...session} value={c.instructions} change={instructions => change({ instructions })} />
    <div className="end"><button className="btn small primary" onClick={next}>Настроить поля <ArrowRight size={15} /></button></div>
  </div>
}
