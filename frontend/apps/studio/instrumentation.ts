import * as Sentry from '@sentry/nextjs'

export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    await import('./sentry.server.config')

    const { IS_PLATFORM } = await import('./lib/constants')
    if (!IS_PLATFORM && process.env.NODE_ENV === 'production') {
      const { startScheduler } = await import('./lib/api/self-hosted/scheduler')
      startScheduler()
    }
  }

  if (process.env.NEXT_RUNTIME === 'edge') {
    await import('./sentry.edge.config')
  }
}

export const onRequestError = Sentry.captureRequestError
