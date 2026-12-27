import { describe, expect, it } from 'vitest'

import {
  connectExample,
  readExample,
} from './AnalyticsBuckets/AnalyticsBucketDetails/connectExamples'
import { isBucketTypeUnavailable } from './BucketTypeUnavailable'
import {
  insertExample,
  searchExample,
} from './VectorBuckets/VectorBucketDetails/VectorBucketTableExamples.utils'
import { ResponseError } from '@/types'

const index = (dimension: number, nonFilterableMetadataKeys?: string[]) => ({
  indexName: 'articles',
  vectorBucketName: 'help-center',
  dataType: 'float32' as const,
  dimension,
  distanceMetric: 'cosine' as const,
  creationTime: '',
  metadataConfiguration: { nonFilterableMetadataKeys },
})
const url = 'https://api.example.com/projects/shop'

describe('the code on the pages of vector and analytics buckets', () => {
  it('names the bucket, the table and the address of the project', () => {
    for (const code of [insertExample(index(3) as any, url), searchExample(index(3) as any, url)]) {
      expect(code).toContain(`createClient("${url}", process.env.SERVICE_ROLE_KEY)`)
      expect(code).toContain('.from("help-center")\n  .index("articles")')
    }
    expect(connectExample({ apiUrl: url, bucket: 'lake' })).toContain(
      `"uri": "${url}/storage/v1/iceberg",\n        "warehouse": "lake"`
    )
    expect(readExample('app.events')).toContain('load_table("app.events")')
  })

  it('shows as many numbers as a vector has, or that there are more', () => {
    expect(insertExample(index(1) as any, url)).toContain('float32: [0.1] ')
    expect(insertExample(index(2) as any, url)).toContain('float32: [0.1, 0.2] ')
    expect(insertExample(index(1536) as any, url)).toContain('float32: [0.1, 0.2, /* … */] ')
    expect(insertExample(index(1536) as any, url)).toContain('has 1536 numbers')
  })

  it('writes metadata keys that would break the code as text', () => {
    expect(insertExample(index(3, ['long "text"']) as any, url)).toContain(`"long \\"text\\"": `)
  })

  it('never holds a key', () => {
    const code = connectExample({ apiUrl: url, bucket: 'lake' })
    expect(code.match(/os\.environ\["SERVICE_ROLE_KEY"\]/g)).toHaveLength(2)
    expect(code).not.toMatch(/eyJ/)
  })
})

describe('a project whose Storage is older', () => {
  it('is told apart from one that fails', () => {
    expect(isBucketTypeUnavailable(new ResponseError('older', 501))).toBe(true)
    expect(isBucketTypeUnavailable(new ResponseError('down', 502))).toBe(false)
    expect(isBucketTypeUnavailable(null)).toBe(false)
  })
})
