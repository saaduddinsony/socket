import { useParams } from 'common'
import { Code } from 'lucide-react'
import {
  Button,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetSection,
  SheetTitle,
  SheetTrigger,
} from 'ui'
import { CodeBlock } from 'ui-patterns/CodeBlock'

import { insertExample, searchExample } from './VectorBucketTableExamples.utils'
import { useProjectApiUrl } from '@/data/config/project-endpoint-query'
import type { VectorBucketIndex } from '@/data/storage/vector-buckets-indexes-query'

interface VectorBucketTableExamplesSheetProps {
  index: VectorBucketIndex
}

export const VectorBucketTableExamplesSheet = ({ index }: VectorBucketTableExamplesSheetProps) => {
  const { ref: projectRef } = useParams()
  const { data: apiUrl = '' } = useProjectApiUrl({ projectRef })

  const examples = [
    { title: 'Insert vectors', code: insertExample(index, apiUrl) },
    { title: 'Find the closest ones', code: searchExample(index, apiUrl) },
  ]

  return (
    <Sheet>
      <SheetTrigger asChild>
        <Button type="default" icon={<Code size={12} className="text-foreground-lighter" />}>
          Use in code
        </Button>
      </SheetTrigger>
      <SheetContent size="lg" className="flex flex-col gap-0">
        <SheetHeader>
          <SheetTitle>Use “{index.indexName}” in code</SheetTitle>
          <SheetDescription>
            Vectors are written and searched with the service role key, from your own server.
          </SheetDescription>
        </SheetHeader>
        <SheetSection className="flex flex-col gap-6 overflow-auto flex-grow">
          {examples.map(({ title, code }) => (
            <section key={title} className="flex flex-col gap-2">
              <h3 className="text-sm text-foreground">{title}</h3>
              <CodeBlock
                hideLineNumbers
                wrapperClassName="[&_pre]:px-4 [&_pre]:py-3"
                className="[&_code]:text-foreground"
                language="js"
                value={code}
              />
            </section>
          ))}
        </SheetSection>
      </SheetContent>
    </Sheet>
  )
}
