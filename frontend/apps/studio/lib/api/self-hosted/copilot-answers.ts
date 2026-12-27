// What Project Copilot answers. The texts are prepared: no AI model is asked and nothing in
// the project is changed. So every answer says what a person can do, and none of them may
// say that something was done.

const REMOVES =
  /\b(drop\s+(table|database|schema|column)|truncate|delete\s+(from|table)|remove\s+table)\b/i

export type CopilotQuestion = 'tables' | 'remove' | 'create' | 'connect' | 'other'

export function questionOf(message: string): CopilotQuestion {
  const text = message.toLowerCase()
  if (/(show|list|what) tables/.test(text)) return 'tables'
  if (REMOVES.test(text)) return 'remove'
  if (text.includes('create table')) return 'create'
  if (/connect|connection string|api key/.test(text)) return 'connect'
  return 'other'
}

export function preparedAnswer(
  question: Exclude<CopilotQuestion, 'tables'>,
  { projectRef, url }: { projectRef: string; url: string }
): string {
  switch (question) {
    case 'remove':
      return `I can't change your database, so **nothing was deleted**.\n\nTo remove something, run the statement yourself in the **SQL Editor**, or use the **Table Editor**. Make a backup first under **Database → Backups** if you may need the data again.`
    case 'create':
      return `I can't create tables for you yet. Here is a table to start from:\n\n\`\`\`sql\nCREATE TABLE IF NOT EXISTS example_table (\n  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),\n  name TEXT NOT NULL,\n  created_at TIMESTAMPTZ DEFAULT NOW()\n);\n\`\`\`\n\nChange it to what you need and run it in the **SQL Editor**.`
    case 'connect':
      return `To connect an application or a coding agent to this project:\n\n- **Project Ref**: \`${projectRef}\`\n- **URL**: \`${url}\`\n\nYour API keys are under **Project Settings → API Keys**.`
    case 'other':
      return `I only have a few prepared answers so far, and I can't change anything in your project. You can ask me:\n\n1. **"List tables"** to see the tables of this project.\n2. **"Create table"** for a statement to start from.\n3. **"Connect"** for the address of this project and where its keys are.\n\nFor answers from an AI model, make an agent under **Agents**. It uses the keys under **Project Settings → LLM Provider Keys**.`
  }
}
