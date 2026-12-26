import { useState } from 'react'
import type { Call, Campaign, Contact, PhoneStatus } from '../shared.ts'
import { workPlan, type WorkItem } from '../work-plan.ts'
import { ContactPlan } from './ContactPlan.tsx'
import { WorkQueue } from './WorkQueue.tsx'

type Props = {
  initiallyOpen?: boolean
  campaign: Campaign, contacts: Contact[], calls: Call[], phoneStatus: PhoneStatus,
  bans: ReadonlySet<string>, openCall: (id: string) => void, refresh: () => void
}

export function TaskPanel({ initiallyOpen, campaign, contacts, calls, phoneStatus, bans, openCall, refresh }: Props) {
  const [selection, select] = useState<{ contact: Contact, stage: boolean }>()
  const [notice, setNotice] = useState('')
  // Use the same snapshot as the board, including its permission and stop-list updates.
  const items = workPlan(campaign, contacts, calls, bans, Date.now())

  function open(item: WorkItem) {
    const contact = contacts.find(p => p.id === item.contactId)
    if (!contact) return
    setNotice('')
    switch (item.kind) {
      case 'stage':
      case 'time':
      case 'schedule':
      case 'overdue':
        select({ contact, stage: item.kind === 'stage' })
        return
      case 'conflict':
      case 'review':
        location.hash = '#results/task/' + contact.id
        return
      default:
        if (item.callId && !item.dueAt) openCall(item.callId)
        else location.hash = '#phone/contacts/' + contact.id
    }
  }

  return <>
    <WorkQueue initiallyOpen={initiallyOpen} items={items} contacts={contacts} timezone={campaign.config.phone.timezone} open={open}/>
    {notice && <div className="kb-message" role="status">{notice}</div>}
    {selection && <ContactPlan initial={selection.contact}
      move={selection.stage ? { to: null } : undefined}
      live={contacts.find(p => p.id === selection.contact.id)} campaign={campaign}
      blocked={bans.has(selection.contact.phone)} phone={phoneStatus} onClose={() => select(undefined)}
      onSaved={message => { setNotice(message); select(undefined); refresh() }}/>}
  </>
}
