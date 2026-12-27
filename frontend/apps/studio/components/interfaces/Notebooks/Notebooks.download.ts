import { notebookFileName, notebookToFile, type NotebookFile } from '@/lib/notebooks/notebook'

export function downloadNotebook(notebook: NotebookFile) {
  const url = URL.createObjectURL(new Blob([notebookToFile(notebook)], { type: 'text/markdown' }))
  const link = document.createElement('a')
  link.href = url
  link.download = notebookFileName(notebook.name)
  link.click()
  URL.revokeObjectURL(url)
}
