// Image resizing: a resizer of the project's own, which can read this project's files only.
//
// A resizer asks for no key. So it is on a network of its own kind, which only resizers and
// the storage services that use them are on: SQL that runs in a project cannot reach it.

import { envToMap, networking } from '../spec.mjs'

const PORT = 5001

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
    // The default one listens on a name that only exists on Socket's internal network
    env.set('IMGPROXY_BIND', `:${PORT}`)
    return [
      ctx.copy('imgproxy', ctx.base.imgproxy, env, {
        NetworkMode: ctx.keylessNetwork,
        // The project's files, read only. No other project's files are in reach.
        Binds: [`${ctx.names.storageData}:${storagePath(ctx)}:ro`],
        // One large picture must not take the server down
        Memory: 256 * 1024 * 1024,
      }, {
        NetworkingConfig: networking(ctx.keylessNetwork, ctx.resource('imgproxy')),
      }),
    ]
  },

  /** The project's own containers that also join the network of the resizers. */
  coreOnKeylessNetwork: ['storage'],

  coreEnv(ctx, enabled) {
    // Switched off, the address is left alone: storage does not use it
    if (!enabled) return { storage: { ENABLE_IMAGE_TRANSFORMATION: 'false' } }
    return {
      storage: {
        ENABLE_IMAGE_TRANSFORMATION: 'true',
        IMGPROXY_URL: `http://${ctx.resource('imgproxy')}:${PORT}`,
      },
    }
  },
}
