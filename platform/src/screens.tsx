import { lazy, Suspense, type ComponentType } from 'react'
import { Spin } from './ui.tsx'

// Keep the cascade stable on deep links and on later tab switches. Only
// the code of the chosen editor, CRM or journal is requested on demand.
import './field-settings.css'
import './crm-blocks.css'
import './resources.css'
import './builder.css'
import './funnel.css'
import './queue.css'
import './manager-note.css'
import './kanban.css'
import './positions.css'
import './offer-summary.css'
import './work-queue.css'
import './crm-filters.css'

function screen<P extends object>(load: () => Promise<{ default: ComponentType<P> }>) {
  const Page = lazy(async () => {
    try { return await load() }
    catch { return { default: () => <div className="notice error" role="alert">
      Не удалось загрузить раздел. Проверьте соединение, сохраните открытый черновик и обновите страницу.
    </div> } }
  })
  return function Screen(props: P) {
    return <Suspense fallback={<div className="hint" role="status"><Spin/> Открываем раздел…</div>}>
      <Page {...props}/>
    </Suspense>
  }
}

export const Builder = screen(async () => ({ default: (await import('./Builder.tsx')).Builder }))
export const Funnel = screen(() => import('./Funnel.tsx'))
export const Journal = screen(() => import('./Journal.tsx'))
