import { useState } from 'react'
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogSection,
  DialogSectionSeparator,
  DialogTitle,
  Input_Shadcn_,
  Label_Shadcn_,
} from 'ui'

type Props = {
  open: boolean
  title: string
  description: string
  points: string[]
  projectName: string
  action: string
  danger?: boolean
  isPending: boolean
  onConfirm: () => void
  onClose: () => void
}

/** Says what a step does, and lets it start once the person typed the project's name. */
export const ConfirmPostgresDialog = ({
  open,
  title,
  description,
  points,
  projectName,
  action,
  danger = false,
  isPending,
  onConfirm,
  onClose,
}: Props) => {
  const [typed, setTyped] = useState('')
  const close = () => {
    setTyped('')
    onClose()
  }
  const matches = typed.trim() === projectName.trim()

  return (
    <Dialog open={open} onOpenChange={(value) => !value && close()}>
      <DialogContent size="medium">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <DialogSectionSeparator />
        <form
          onSubmit={(event) => {
            event.preventDefault()
            if (matches && !isPending) onConfirm()
          }}
        >
          <DialogSection className="flex flex-col gap-3 text-sm text-foreground-light">
            <ul className="m-0 flex list-disc flex-col gap-2 pl-5">
              {points.map((point) => (
                <li key={point}>{point}</li>
              ))}
            </ul>
            <div className="mt-2 flex flex-col gap-2">
              <Label_Shadcn_ htmlFor="postgres-confirm">
                Type <span className="text-foreground font-medium">{projectName}</span> to confirm
              </Label_Shadcn_>
              <Input_Shadcn_
                id="postgres-confirm"
                autoComplete="off"
                value={typed}
                onChange={(event) => setTyped(event.target.value)}
              />
            </div>
          </DialogSection>
          <DialogFooter>
            <Button type="default" onClick={close}>
              Cancel
            </Button>
            <Button
              type={danger ? 'danger' : 'primary'}
              htmlType="submit"
              loading={isPending}
              disabled={!matches}
            >
              {action}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
