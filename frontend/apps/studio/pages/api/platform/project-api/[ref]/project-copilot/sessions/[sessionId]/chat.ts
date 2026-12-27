import { NextApiRequest, NextApiResponse } from 'next'
import apiWrapper from '@/lib/api/apiWrapper'
import { preparedAnswer, questionOf } from '@/lib/api/self-hosted/copilot-answers'
import { saveCopilotMessage } from '@/lib/api/self-hosted/metadata'
import { executeProjectSql } from '@/lib/api/self-hosted/project-role'
import { PROJECT_ENDPOINT, PROJECT_ENDPOINT_PROTOCOL } from '@/lib/constants/api'

export const config = {
  api: {
    bodyParser: true,
  },
}

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', ['POST'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  }

  const { ref, sessionId } = req.query
  const projectRef = (Array.isArray(ref) ? ref[0] : ref) || 'default'
  const sId = Array.isArray(sessionId) ? sessionId[0] : sessionId

  if (!sId) {
    return res.status(400).json({ error: { message: 'Missing sessionId' } })
  }

  const { message } = req.body || {}
  if (!message || typeof message !== 'string') {
    return res.status(400).json({ error: { message: 'Message is required' } })
  }

  const userMsgId = `msg_user_${Date.now()}`
  const saved = await saveCopilotMessage(projectRef, sId, {
    id: userMsgId,
    role: 'user',
    content: message,
  })
  if (!saved) return res.status(404).json({ error: { message: 'Chat not found' } })

  // Set SSE response headers
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  })

  const sendEvent = (data: any) => {
    res.write(`data: ${JSON.stringify(data)}\n\n`)
  }

  const assistantMsgId = `msg_asst_${Date.now()}`

  try {
    let reply: string
    const question = questionOf(message)
    if (question === 'tables') {
      const { data, error } = await executeProjectSql<{ table_name: string }>({
        query: `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name;`,
      })
      if (error) throw error
      const tableList = data?.map((t) => `- \`${t.table_name}\``).join('\n')
      reply = tableList
        ? `These are the tables in the \`public\` schema of **${projectRef}**:\n\n${tableList}`
        : `There are no tables in the \`public\` schema of **${projectRef}** yet.`
    } else {
      const url = `${PROJECT_ENDPOINT_PROTOCOL}://${PROJECT_ENDPOINT}`
      reply = preparedAnswer(question, { projectRef, url })
    }

    // Stream reply chunks
    const chunks = reply.split(' ')
    for (const chunk of chunks) {
      sendEvent({ event: 'delta', content: `${chunk} ` })
      await new Promise((r) => setTimeout(r, 20))
    }

    sendEvent({ event: 'complete', message_id: assistantMsgId, content: reply })
    res.write('data: [DONE]\n\n')
    res.end()

    await saveCopilotMessage(projectRef, sId, {
      id: assistantMsgId,
      role: 'assistant',
      content: reply,
    })
  } catch (err: any) {
    console.error('[project-copilot] chat handler error:', err)
    sendEvent({ event: 'error', error: err.message || 'Stream error occurred' })
    res.write('data: [DONE]\n\n')
    res.end()
  }
}
