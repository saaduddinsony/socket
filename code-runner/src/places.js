// Who may run now: a few at once, a short queue, and a limit per hour.

import { RequestError } from './limits.js'

export class Places {
  constructor(limits, now = () => Date.now()) {
    this.limits = limits
    this.now = now
    this.free = Array.from({ length: limits.atOnce }, (_, index) => index)
    this.queue = []
    this.starts = []
  }

  get running() {
    return this.limits.atOnce - this.free.length
  }

  get waiting() {
    return this.queue.length
  }

  /** Resolves with the number of a place. Every place must be given back with `leave`. */
  enter() {
    const hourAgo = this.now() - 3_600_000
    this.starts = this.starts.filter((time) => time > hourAgo)
    if (this.starts.length >= this.limits.perHour) {
      return Promise.reject(
        new RequestError(429, `This project has run ${this.limits.perHour} programs in the last hour, which is its limit`)
      )
    }
    if (!this.free.length && this.queue.length >= this.limits.waiting) {
      return Promise.reject(new RequestError(429, 'Too many programs are waiting. Try again in a minute'))
    }
    this.starts.push(this.now())
    if (this.free.length) return Promise.resolve(this.free.shift())
    return new Promise((resolve, reject) => {
      const entry = { resolve }
      entry.timer = setTimeout(() => {
        this.queue = this.queue.filter((other) => other !== entry)
        reject(new RequestError(429, 'No place became free in time. Try again in a minute'))
      }, this.limits.waitSeconds * 1000)
      this.queue.push(entry)
    })
  }

  leave(place) {
    const next = this.queue.shift()
    if (!next) {
      this.free.push(place)
      return
    }
    clearTimeout(next.timer)
    next.resolve(place)
  }
}
