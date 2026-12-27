import { components } from 'api-types'
import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { methodNotAllowed, sendSettingsError } from '@/lib/api/self-hosted/settings-response'
import {
  getStorageSettings,
  type StorageSettings,
  updateStorageSettings,
} from '@/lib/api/self-hosted/storage-config'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  try {
    switch (req.method) {
      case 'GET':
        return res.status(200).json(respond(await getStorageSettings()))
      case 'PATCH': {
        const body = req.body ?? {}
        const saved = await updateStorageSettings({
          fileSizeLimit: body.fileSizeLimit,
          imageTransformation: body.features?.imageTransformation?.enabled,
          s3Protocol: body.features?.s3Protocol?.enabled,
        })
        return res.status(200).json(respond(saved))
      }
      default:
        return methodNotAllowed(res, req.method, ['GET', 'PATCH'])
    }
  } catch (error) {
    return sendSettingsError(res, error)
  }
}

function respond(settings: StorageSettings): components['schemas']['StorageConfigResponse'] {
  return {
    // The pinned storage service lists with the newer method and has no table catalog
    capabilities: { iceberg_catalog: false, list_v2: true },
    databasePoolMode: 'single_use',
    external: { upstreamTarget: 'main' },
    features: {
      icebergCatalog: { enabled: false, maxCatalogs: 0, maxNamespaces: 0, maxTables: 0 },
      imageTransformation: { enabled: settings.imageTransformation },
      s3Protocol: { enabled: settings.s3Protocol },
      vectorBuckets: { enabled: false, maxBuckets: 0, maxIndexes: 0 },
    },
    fileSizeLimit: settings.fileSizeLimit,
    migrationVersion: '',
  }
}
