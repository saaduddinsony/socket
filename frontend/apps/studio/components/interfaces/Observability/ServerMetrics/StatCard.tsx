import type { ReactNode } from 'react'
import { Card } from 'ui'

interface StatCardProps {
  title: string
  value?: ReactNode
  description?: string
}

export const StatCard = ({ title, value, description }: StatCardProps) => (
  <Card className="p-5">
    <h3 className="text-sm text-foreground-light">{title}</h3>
    <p className="text-2xl tabular-nums mt-1 min-h-8">{value ?? '–'}</p>
    {description && <p className="text-xs text-foreground-lighter mt-1">{description}</p>}
  </Card>
)
