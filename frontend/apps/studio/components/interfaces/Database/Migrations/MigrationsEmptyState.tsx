import { Terminal } from 'lucide-react'
import { Card, CardContent, CardHeader, CardTitle } from 'ui'
import { EmptyStatePresentational } from 'ui-patterns'

import CommandRender from '@/components/ui/CommandRender'

export const MigrationsEmptyState = () => {
  const commands = [
    {
      comment: 'Create a new migration called "new-migration"',
      command: `supabase migration new new-migration`,
      jsx: () => {
        return (
          <>
            <span className="text-brand-600">supabase</span> migration new new-migration
          </>
        )
      },
    },
    {
      comment: 'Run all migrations against this database (connection string: Connect button)',
      command: `supabase db push --db-url "<connection string>"`,
      jsx: () => {
        return (
          <>
            <span className="text-brand-600">supabase</span>
            {' db push --db-url "<connection string>"'}
          </>
        )
      },
    },
  ]

  return (
    <EmptyStatePresentational
      icon={Terminal}
      title="Run your first migration"
      description="Create and run your first migration with the Supabase CLI, which works with any Postgres database."
      className="gap-y-6"
    >
      <Card>
        <CardHeader>
          <CardTitle>Terminal instructions</CardTitle>
        </CardHeader>
        <CardContent>
          <CommandRender commands={commands} />
        </CardContent>
      </Card>
    </EmptyStatePresentational>
  )
}
