import { Transform } from 'node:stream'

/** Drops whole lines from a stream of SQL. */
export function dropLines(pattern) {
  let rest = ''
  return new Transform({
    transform(chunk, _encoding, done) {
      const lines = (rest + chunk.toString('latin1')).split('\n')
      rest = lines.pop()
      const kept = lines.filter((line) => !pattern.test(line))
      if (kept.length) this.push(Buffer.from(kept.join('\n') + '\n', 'latin1'))
      done()
    },
    flush(done) {
      if (rest && !pattern.test(rest)) this.push(Buffer.from(rest, 'latin1'))
      done()
    },
  })
}
