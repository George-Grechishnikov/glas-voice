import type { ScriptHistory } from './script-history.ts'
import { useState, type KeyboardEvent, type ReactNode } from 'react'
import { AlignLeft, Database, GitFork, Layers3, Workflow } from 'lucide-react'
import { editorLimits, newRule } from './editor-model.ts'
import { focusEditor, type EditorProps } from './EditorControls.tsx'
import { FieldsEditor } from './FieldsEditor.tsx'
import { ruleKey, RulesEditor } from './RulesEditor.tsx'
import { ScriptEditor } from './ScriptEditor.tsx'
import Resources from './Resources.tsx'
import { uid } from './ui.tsx'
import { useTabMarker } from './useTabMarker.ts'
import './builder.css'

export { names } from './RulesEditor.tsx'
const tabs = [
  ['script', 'Сценарий', AlignLeft], ['fields', 'Поля CRM', Layers3], ['rules', 'Этапы и правила', GitFork],
  ['knowledge', 'База знаний', Database], ['tools', 'Инструменты', Workflow]
] as const
export type Section = typeof tabs[number][0]
type Props = EditorProps & { section: Section, setSection: (s: Section) => void, actions: ReactNode }

export function Builder({ config, change, section, setSection, actions }: Props) {
  const marker = useTabMarker(section)
  const [script, remember] = useState<ScriptHistory>()
  const { fields, rules, stages, knowledge, tools } = config
  const short = { script: 'Сценарий', fields: 'Поля', rules: 'Правила', knowledge: 'Знания', tools: 'API' }
  const counts = { script: undefined, fields: fields.length, rules: undefined, knowledge: knowledge.length, tools: tools.length }
  const editor = { config, change }
  function navigateSections(event: KeyboardEvent<HTMLDivElement>) {
    if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return
    const buttons = Array.from(event.currentTarget.querySelectorAll('button'))
    const index = buttons.indexOf(event.target as HTMLButtonElement)
    if (index < 0) return
    const next = { Home: 0, End: buttons.length - 1, ArrowLeft: (index + buttons.length - 1) % buttons.length,
      ArrowRight: (index + 1) % buttons.length }[event.key]
    if (next == null) return
    event.preventDefault()
    buttons[next].focus()
  }
  function showFields() {
    setSection('fields')
    requestAnimationFrame(() => document.getElementById('fields-heading')?.focus({ preventScroll: true }))
  }
  function showRules(id?: string) {
    if (section !== 'rules') setSection('rules')
    if (id) focusEditor(ruleKey(id))
    else requestAnimationFrame(() => document.getElementById('stages-heading')?.focus({ preventScroll: true }))
  }
  function addRule(fieldId = fields[0]?.id, stageId = stages[0]?.id) {
    if (!fieldId || !stageId || rules.length >= editorLimits.rules) return
    const rule = newRule(uid('rule'), fieldId, stageId)
    change({ rules: [...rules, rule] })
    showRules(rule.id)
  }
  return <div className="builder">
    <div className="section-tabs" onKeyDown={navigateSections} role="navigation" aria-label="Редактор кампании">
      {tabs.map(([key, title, Icon]) => <button key={key} aria-label={title}
        title={key === 'rules' ? 'Этапов — ' + stages.length + ' · Правил — ' + rules.length : title} aria-current={section === key ? 'true' : undefined}
        className={section === key ? 'on' : ''} onClick={() => setSection(key)}>
        <Icon size={18} /><span className="wide-title">{title}</span><span className="mobile-title">{short[key]}</span>
        {counts[key] ? <small>{counts[key]}</small> : null}
        {section === key && <i ref={marker} aria-hidden="true" className="tab-marker"/>}
      </button>)}
    </div>
    <div className="editor">
      {actions}
      <div className="pane" key={section}>
        {section === 'script' && <ScriptEditor {...editor} session={script} remember={remember} next={showFields} />}
        {section === 'fields' && <FieldsEditor {...editor} addRule={addRule} showRules={showRules} />}
        {section === 'rules' && <RulesEditor {...editor} addRule={addRule} showFields={showFields} />}
        {(section === 'tools' || section === 'knowledge') && <Resources {...editor} mode={section} />}
      </div>
    </div>
  </div>
}
