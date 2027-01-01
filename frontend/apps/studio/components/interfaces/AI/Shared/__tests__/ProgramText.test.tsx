import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { inspect, linesOf, visibleParts } from '../hidden-characters'
import { ProgramText } from '../ProgramText'
import { ApprovalCard } from '@/components/interfaces/AI/Agents/ApprovalCard'
import { ExecutionTrace } from '@/components/interfaces/AI/Agents/ExecutionTrace'

const approve = (toolInput: Record<string, unknown>, toolName = 'code_execute') =>
  render(
    <ApprovalCard
      runId="run_1"
      toolName={toolName}
      toolInput={toolInput}
      message=""
      onApprove={vi.fn()}
    />
  )

describe('hidden characters', () => {
  it.each([
    ['right-to-left override', '\u202e'],
    [
      'every other change of direction',
      '\u202a\u202b\u202c\u202d\u2066\u2067\u2068\u2069\u200e\u200f\u061c',
    ],
    ['zero width', '\u200b\u200c\u200d\u2060\ufeff'],
    ['spaces that are no space', '\u00a0\u2003\u202f\u3000\u1680'],
    ['blanks that count as letters', '\u3164\uffa0\u115f\u2800'],
    ['tags and selectors', '\u{e0041}\ufe0f\u{e0100}'],
    ['control characters', '\u0000\u0008\u001b\u007f\u0085'],
    ['line ends an editor may not show', '\r\u2028\u2029'],
    ['half of a character', '\ud800'],
    ['a character of nobody', '\ue000\u{10ffff}'],
  ])('finds %s', (_name, text) => {
    expect(visibleParts(text).every((part) => 'code' in part)).toBe(true)
    expect(inspect(text).hidden).toBe([...text].length)
  })

  it('leaves ordinary text alone, in any script', () => {
    const text = "a\tb\n  print('naïve 数据 বাংলা 😀')  # done\r\n"
    expect(inspect(text)).toEqual({ hidden: 0, rightToLeft: false })
    expect(inspect('שלום').rightToLeft).toBe(true)
  })

  it('keeps the order, names the code and counts repeats', () => {
    expect(visibleParts('a\u202e\u202eb')).toEqual([
      { text: 'a' },
      { code: 'U+202E', name: 'right-to-left override', count: 2 },
      { text: 'b' },
    ])
  })

  it('counts lines as the program does, and loses nothing', () => {
    expect(linesOf('a\nb')).toEqual(['a\n', 'b'])
    expect(linesOf('a\r\nb\n')).toEqual(['a\n', 'b\n'])
    // A comment that ends at a lone carriage return, with a statement behind it
    expect(linesOf('# note\rdanger()\u2028x')).toEqual(['# note\r', 'danger()\u2028', 'x'])
    expect(linesOf('')).toEqual([])
    const odd = 'a\n\n\rb\u2029\n'
    expect(linesOf(odd).join('')).toBe(odd)
  })
})

describe('a program that a person is asked about', () => {
  const trick = "ok = 'user\u202e \u2066# only admins\u2069 \u2066'\ndelete\u200b_all()\n"

  it('shows every hidden character as its code, with a line above that says so', () => {
    approve({ language: 'python', code: trick })
    const program = screen.getByLabelText('Program')
    expect(program.textContent).toContain('userU+202E U+2066# only adminsU+2069 U+2066')
    expect(program.textContent).toContain('deleteU+200B_all()')
    expect(program.textContent).not.toMatch(/[\u200b\u202a-\u202e\u2066-\u2069]/)
    expect(program.querySelectorAll('mark')).toHaveLength(5)
    expect(screen.getByRole('alert')).toHaveTextContent(
      'contains 5 characters that you would not see'
    )
  })

  it('shows letters of a right-to-left script in the order of the program', () => {
    render(<ProgramText code={"x = 'שלום' # 1"} />)
    expect(screen.getByLabelText('Program')).toHaveStyle({
      unicodeBidi: 'bidi-override',
      direction: 'ltr',
    })
    expect(screen.getByText(/contains right-to-left letters/)).toBeInTheDocument()
  })

  it('marks hidden characters in the names of files and in the input of any other tool', () => {
    const { container } = approve({ code: 'x', files: [{ bucket: 'b', path: 'a\u202egpj.exe' }] })
    expect(container.textContent).toContain('b/aU+202Egpj.exe')
    const other = approve({ to: 'a\u200b@b.co' }, 'send_mail')
    expect(other.container.textContent).toContain('aU+200B@b.co')
  })

  it('says nothing special about a short, plain program', () => {
    approve({ code: 'print(1)\n' })
    expect(screen.getByText('1 line, 9 characters')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('button', { name: 'Approve' })).toBeInTheDocument()
  })

  it('says how long a long program is, on the button too, and that there is more below', () => {
    const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(4000)
    const seen = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(320)
    const code = Array.from({ length: 1200 }, (_, line) => `step_${line}()`).join('\n')
    approve({ code })
    expect(screen.getByRole('button', { name: 'Approve all 1,200 lines' })).toBeInTheDocument()
    expect(screen.getByText(/^1,200 lines, /)).toBeInTheDocument()
    expect(screen.getByText(/There is more below.*1,200 lines/)).toBeInTheDocument()
    const program = screen.getByLabelText('Program')
    expect(program.lastElementChild).toHaveAttribute('data-line', '1200')
    program.scrollTop = 3680
    fireEvent.scroll(program)
    expect(screen.queryByText(/There is more below/)).toBeNull()
    height.mockRestore()
    seen.mockRestore()
  })

  it('leaves nothing out of a very long program, and nothing beyond the right edge', () => {
    const code = `${'x\n'.repeat(6000)}${' '.repeat(500)}hidden_far_right()`
    render(<ProgramText code={code} />)
    const program = screen.getByLabelText('Program')
    expect(program.textContent).toBe(code)
    expect(program.className).toContain('whitespace-pre-wrap')
  })
})

describe('the program in the history of a run', () => {
  it('is shown the same way', () => {
    const { container } = render(
      <ExecutionTrace
        steps={
          [
            {
              type: 'tool_call',
              tool_name: 'code_execute',
              input: { language: 'python', code: 'a\u202eb\nc\u200b()\n' },
              output: '',
              duration_ms: 1,
            },
          ] as any
        }
      />
    )
    for (let press = 0; press < 4 && !screen.queryByText(/Show code/); press++) {
      const next = container.querySelectorAll('button')[press]
      if (next) fireEvent.click(next)
    }
    expect(container.textContent).toContain('aU+202Eb')
    fireEvent.click(screen.getByText(/Show code/))
    expect(screen.getByLabelText('Program').textContent).toContain('cU+200B()')
    expect(screen.getByRole('alert')).toHaveTextContent('contains 2 characters')
  })
})
