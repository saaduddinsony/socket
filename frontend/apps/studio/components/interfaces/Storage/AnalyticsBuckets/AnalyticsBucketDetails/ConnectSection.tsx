import { useParams } from 'common'
import Link from 'next/link'
import { Button } from 'ui'
import { CodeBlock } from 'ui-patterns/CodeBlock'

import { connectExample, readExample, writeExample } from './connectExamples'
import {
  ScaffoldSection,
  ScaffoldSectionDescription,
  ScaffoldSectionTitle,
} from '@/components/layouts/Scaffold'
import { useProjectApiUrl } from '@/data/config/project-endpoint-query'

export const ConnectSection = ({ bucket }: { bucket: string }) => {
  const { ref } = useParams()
  const { data: apiUrl = '' } = useProjectApiUrl({ projectRef: ref })

  const examples = [
    { title: 'Connect', code: connectExample({ apiUrl, bucket }) },
    { title: 'Write rows', code: writeExample() },
    { title: 'Read them back', code: readExample() },
  ]

  return (
    <ScaffoldSection isFullWidth className="flex flex-col gap-y-4">
      <header className="flex flex-col gap-y-4 md:flex-row md:items-end md:justify-between gap-x-8">
        <div>
          <ScaffoldSectionTitle>Write and read data</ScaffoldSectionTitle>
          <ScaffoldSectionDescription>
            Rows go in and out with a tool that knows Iceberg, such as PyIceberg in Python. Run it
            on your own server: it uses the service role key.
          </ScaffoldSectionDescription>
        </div>
        <Button asChild type="default" className="w-fit">
          <Link href={`/project/${ref}/settings/api-keys`}>API keys</Link>
        </Button>
      </header>
      {examples.map(({ title, code }) => (
        <section key={title} className="flex flex-col gap-2">
          <h3 className="text-sm text-foreground">{title}</h3>
          <CodeBlock
            hideLineNumbers
            wrapperClassName="[&_pre]:px-4 [&_pre]:py-3"
            className="[&_code]:text-foreground"
            language="python"
            value={code}
          />
        </section>
      ))}
    </ScaffoldSection>
  )
}
