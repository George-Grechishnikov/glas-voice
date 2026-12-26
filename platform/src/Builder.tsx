import type { ReactNode } from 'react'
import { AlignLeft, ArrowRight, Database, GitFork, Layers3, Workflow } from 'lucide-react'
import { editorLimits, newRule } from './editor-model.ts'
import { focusEditor, type EditorProps } from './EditorControls.tsx'
import { FieldsEditor } from './FieldsEditor.tsx'
import { ruleKey, RulesEditor } from './RulesEditor.tsx'
import { ScriptEditor } from './ScriptEditor.tsx'
import Resources from './Resources.tsx'
import { uid } from './ui.tsx'
import './builder.css'

export { names } from './RulesEditor.tsx'
const tabs = [
  ['script', 'Сценарий', AlignLeft], ['fields', 'Поля CRM', Layers3], ['rules', 'Этапы и правила', GitFork],
  ['knowledge', 'База знаний', Database], ['tools', 'Инструменты', Workflow]
] as const
export type Section = typeof tabs[number][0]
type Props = EditorProps & { section: Section, setSection: (s: Section) => void, actions: ReactNode }

export function Builder({ config, change, section, setSection, actions }: Props) {
  const { fields, rules, stages, knowledge, tools } = config
  const short = { script: 'Сценарий', fields: 'Поля', rules: 'Правила', knowledge: 'База знаний', tools: 'Инструменты' }
  const counts = { script: undefined, fields: fields.length, rules: rules.length, knowledge: knowledge.length, tools: tools.length }
  const editor = { config, change }
  const showFields = () => setSection('fields')
  function showRules(id?: string) {
    if (section !== 'rules') setSection('rules')
    if (id) focusEditor(ruleKey(id))
  }
  function addRule(fieldId = fields[0]?.id, stageId = stages[0]?.id) {
    if (!fieldId || !stageId || rules.length >= editorLimits.rules) return
    const rule = newRule(uid('rule'), fieldId, stageId)
    change({ rules: [...rules, rule] })
    showRules(rule.id)
  }
  return <div className="builder">
    <div className="section-tabs" role="navigation" aria-label="Редактор кампании">
      {tabs.map(([key, title, Icon]) => <button key={key} aria-current={section === key ? 'true' : undefined}
        className={section === key ? 'on' : ''} onClick={() => setSection(key)}>
        <Icon size={18} /><span className="wide-title">{title}</span><span className="mobile-title">{short[key]}</span>
        {counts[key] != null ? <small>{counts[key]}</small> : <ArrowRight size={17} />}
      </button>)}
    </div>
    <div className="editor">
      {actions}
      <div className="pane" key={section}>
        {section === 'script' && <ScriptEditor {...editor} next={showFields} />}
        {section === 'fields' && <FieldsEditor {...editor} addRule={addRule} showRules={showRules} />}
        {section === 'rules' && <RulesEditor {...editor} addRule={addRule} showFields={showFields} />}
        {(section === 'tools' || section === 'knowledge') && <Resources {...editor} mode={section} />}
      </div>
    </div>
  </div>
}
