import { ensure } from './domain.ts'

// Reanalysis is asynchronous. All routes that may edit the same record
// must see the same reservation, including after a worker throws.
export class ReviewJobs {
  private readonly pending = new Set<string>()

  get size() { return this.pending.size }
  has(callId: string) { return this.pending.has(callId) }

  async run<T>(callId: string, task: () => Promise<T>): Promise<T> {
    ensure(!this.pending.has(callId), 'Разбор уже идёт', 409)
    this.pending.add(callId)
    try {
      return await task()
    } finally {
      this.pending.delete(callId)
    }
  }
}
