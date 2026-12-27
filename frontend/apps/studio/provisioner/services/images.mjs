// Image resizing: a resizer of the project's own, which can read this project's files only.

import { envToMap } from '../spec.mjs'

const storagePath = (ctx) =>
  envToMap(ctx.base.storage?.Config?.Env).get('FILE_STORAGE_BACKEND_PATH') || '/var/lib/storage'

export default {
  name: 'images',
  label: 'Image resizing',
  description: 'Resize and convert stored images on request (Storage image transformations).',
  memoryMb: 20,
  needs: ['imgproxy'],
  roles: ['imgproxy'],
  volumes: [],

  containers(ctx) {
    const env = envToMap(ctx.base.imgproxy.Config.Env)
    return [
      ctx.copy('imgproxy', ctx.base.imgproxy, env, {
        // The project's files, read only. No other project's files are in reach.
        Binds: [`${ctx.names.storageData}:${storagePath(ctx)}:ro`],
        // One large picture must not take the server down
        Memory: 256 * 1024 * 1024,
      }),
    ]
  },

  coreEnv(ctx, enabled) {
    const port = /:(\d+)$/.exec(envToMap(ctx.base.imgproxy?.Config?.Env).get('IMGPROXY_BIND') || '')
    // Switched off, the address is left alone: storage does not use it
    if (!enabled) return { storage: { ENABLE_IMAGE_TRANSFORMATION: 'false' } }
    return {
      storage: {
        ENABLE_IMAGE_TRANSFORMATION: 'true',
        IMGPROXY_URL: `http://${ctx.resource('imgproxy')}:${port ? port[1] : '5001'}`,
      },
    }
  },
}
