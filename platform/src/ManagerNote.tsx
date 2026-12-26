import { useState } from 'react'
import { NotebookPen } from 'lucide-react'
import type { Contact } from '../shared.ts'
import { api, Dialog, err, Spin } from './ui.tsx'
import './manager-note.css'

type Props = { contact: Contact, refresh: () => void }

export function ManagerNote({ contact, refresh }: Props) {
  const [edit, setEdit] = useState<{ original: string, text: string }>()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const saved = contact.managerNote ?? ''
  const conflict = edit && edit.original !== saved
  function start() {
    setError('')
    setEdit({ original: saved, text: saved })
  }
  function close() {
    if (!saving && (!edit || edit.original === edit.text.trim() || confirm('Закрыть без сохранения заметки?'))) setEdit(undefined)
  }
  async function save() {
    if (!edit || conflict || saving) return
    setSaving(true)
    try {
      await api('contacts/' + contact.id + '/note', { previous: edit.original, text: edit.text.trim() })
      setEdit(undefined)
    } catch (e) { setError(err(e)) }
    finally { setSaving(false); refresh() }
  }
  return <>
    <button type="button" className="manager-note" title={saved || 'Добавить заметку'} onClick={start}>
      <NotebookPen size={14}/><span>{saved || 'Заметка'}</span>
    </button>
    {edit && <Dialog title="Заметка менеджера" onClose={close} locked={saving}>
      <label className="field"><span>{contact.company || 'Контакт'}</span>
        <textarea autoFocus rows={6} aria-label="Заметка менеджера" maxLength={2000} disabled={saving}
          placeholder="О чём договорились, что нужно уточнить"
          value={edit.text} onChange={e => setEdit({ ...edit, text: e.target.value })} />
      </label>
      <p className="muted">Сохранится в карточке контакта. Очередь и результаты разговора останутся прежними.</p>
      {conflict ? <div className="notice error" role="alert">Заметка изменилась в другом окне. Скопируйте свои правки перед обновлением.
        <button className="btn small" onClick={start}>Загрузить новую запись</button></div>
        : error && <div className="notice error" role="alert">{error}</div>}
      <div className="end"><button className="btn" disabled={saving} onClick={close}>Отмена</button>
        <button className="btn primary" disabled={saving || conflict || saved === edit.text.trim()} onClick={save}>
          {saving && <Spin/>}{edit.text.trim() || !saved ? 'Сохранить' : 'Удалить заметку'}</button></div>
    </Dialog>}
  </>
}
