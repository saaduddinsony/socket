import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { ApprovalCard } from './ApprovalCard'

describe('ApprovalCard', () => {
  it('shows a program line by line, as it will run', () => {
    const code = "import os\nfor name in ['a', 'b']:\n    print(name)  # <b>twice</b>\n"
    render(
      <ApprovalCard
        runId="run_1"
        toolName="code_execute"
        toolInput={{ language: 'python', code, files: [{ bucket: 'reports', path: 'a.csv' }] }}
        message="This agent wants to run a program"
        onApprove={vi.fn()}
      />
    )
    const program = screen.getByLabelText('Program')
    expect(program.tagName).toBe('PRE')
    expect(program.textContent).toBe(code)
    // The files it gets are part of what a person says yes to
    expect(screen.getByText('reports/a.csv')).toBeInTheDocument()
  })
})
