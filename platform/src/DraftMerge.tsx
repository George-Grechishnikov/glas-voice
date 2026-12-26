import { useState } from 'react'
import type { Config } from '../shared.ts'
import { Changes } from './CampaignReview.tsx'
import { reconcileDraft, type Choices } from './draft-merge.ts'
import { Dialog } from './ui.tsx'
import './draft-merge.css'

type Props = {
  base: Config, local: Config, server: Config,
  apply: (draft: Config) => void, close: () => void
}

export function DraftMerge({ base, local, server, apply, close }: Props) {
  const [choices, choose] = useState<Choices>({})
  const { conflicts, merged } = reconcileDraft(base, local, server, choices)
  return <Dialog wide title="Сверить изменения" onClose={close}>
    <p>Кампанию изменили в другом окне. Независимые правки объединятся в редакторе.
      {conflicts.length > 0 && ' Там, где версии расходятся, выберите одну из них.'}</p>
    <div className="draft-diff">
      <section><h3>Ваши правки</h3><Changes before={base} after={local}/></section>
      <section><h3>На сервере</h3><Changes before={base} after={server}/></section>
    </div>
    {conflicts.map(({ area, title }) => <fieldset key={area} className="draft-choices">
      <legend>{title}</legend>
      {(['local', 'server'] as const).map(side => <label key={side}>
        <input type="radio" name={area} checked={choices[area] === side}
          onChange={() => choose(current => ({ ...current, [area]: side }))}/>
        {side === 'local' ? 'Моя версия' : 'С сервера'}
      </label>)}
    </fieldset>)}
    <p className="muted">Сохранить или опубликовать результат можно будет после проверки.</p>
    <div className="end"><button className="btn" onClick={close}>Назад</button>
      <button className="btn primary" disabled={!merged} onClick={() => merged && apply(merged)}>В редактор</button></div>
  </Dialog>
}
