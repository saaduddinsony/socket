import { useParams } from 'common'
import { useState } from 'react'
import { toast } from 'sonner'
import {
  Button,
  Checkbox_Shadcn_,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogSection,
  DialogSectionSeparator,
  DialogTitle,
} from 'ui'

import { useAssignQueries, useUnassignedQueries } from '@/data/content/unassigned-queries'
import { useSelectedProjectQuery } from '@/hooks/misc/useSelectedProject'

/** For owners of the server: queries from before every project had a list of its own. */
export const UnassignedQueries = () => {
  const { ref } = useParams()
  const { data: project } = useSelectedProjectQuery()
  const { data: queries = [] } = useUnassignedQueries(ref)
  const { mutate: assign, isPending } = useAssignQueries(ref)
  const [open, setOpen] = useState(false)
  const [chosen, setChosen] = useState<string[]>([])

  if (queries.length === 0) return null

  const all = chosen.length === queries.length
  const toggle = (id: string) =>
    setChosen((ids) => (ids.includes(id) ? ids.filter((other) => other !== id) : [...ids, id]))

  const onMove = () =>
    assign(chosen, {
      onSuccess: ({ moved }) => {
        toast.success(`Moved ${moved} ${moved === 1 ? 'query' : 'queries'} to this project`)
        setChosen([])
        setOpen(false)
      },
      onError: (error) => toast.error(`The queries could not be moved: ${error.message}`),
    })

  return (
    <div className="mx-4 my-2 rounded-md border bg-surface-100 p-3 text-xs">
      <p className="text-foreground">
        {queries.length === 1 ? '1 query has' : `${queries.length} queries have`} no project
      </p>
      <p className="mt-1 text-foreground-light">
        Saved before every project had its own list. Only owners of this server see{' '}
        {queries.length === 1 ? 'it' : 'them'}.
      </p>
      <Button type="default" size="tiny" className="mt-2" onClick={() => setOpen(true)}>
        Choose a project
      </Button>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent size="large">
          <DialogHeader>
            <DialogTitle>Queries without a project</DialogTitle>
            <DialogDescription>
              Choose the ones that belong to {project?.name ?? 'this project'}. For another project,
              open its SQL Editor and choose there.
            </DialogDescription>
          </DialogHeader>
          <DialogSectionSeparator />
          <DialogSection className="p-0 max-h-[50vh] overflow-y-auto divide-y">
            <label className="flex items-center gap-x-3 px-5 py-2 text-xs text-foreground-light cursor-pointer">
              <Checkbox_Shadcn_
                checked={all}
                onCheckedChange={() => setChosen(all ? [] : queries.map(({ id }) => id))}
              />
              Choose all
            </label>
            {queries.map(({ id, name, folder, sql }) => (
              <label key={id} className="flex items-start gap-x-3 px-5 py-3 cursor-pointer">
                <Checkbox_Shadcn_
                  className="mt-0.5"
                  checked={chosen.includes(id)}
                  onCheckedChange={() => toggle(id)}
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm text-foreground">
                    {folder ? `${folder} / ${name}` : name}
                  </span>
                  <code className="mt-1 block max-h-16 overflow-hidden whitespace-pre-wrap break-words border-0 bg-transparent p-0 text-xs text-foreground-lighter">
                    {sql.trim().slice(0, 300) || 'Empty'}
                  </code>
                </span>
              </label>
            ))}
          </DialogSection>
          <DialogFooter>
            <Button type="default" disabled={isPending} onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button loading={isPending} disabled={chosen.length === 0} onClick={onMove}>
              {chosen.length === 0
                ? 'Move to this project'
                : `Move ${chosen.length} to this project`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
