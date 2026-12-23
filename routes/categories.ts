import escape from 'escape-html'
import type { FastifyInstance } from 'fastify'

import type { Query } from '../types/http.ts'
import { countCategories } from '../utils/categoryCounts.ts'
import { EXAMPLE_HELP, sendText } from '../utils/http.ts'
import { assetTypes as asset_types } from '../utils/schemas.ts'

export default async function (fastify: FastifyInstance) {
  fastify.get('/', async (req, reply) => {
    return sendText(reply, 400, `Please format your request as /categories/[type]${EXAMPLE_HELP}`)
  })

  fastify.get<{ Params: { asset_type: string }; Querystring: Query }>('/:asset_type', async (req, reply) => {
    const asset_type = req.params.asset_type

    // One comma-separated list. The query parser makes a repeated (?in=a&in=b) or bracketed (?in[x]=a) parameter
    // an array or an object, which the counts cannot split.
    if (req.query.in !== undefined && typeof req.query.in !== 'string') {
      return sendText(reply, 400, `in must be a single comma-separated list, e.g. ?in=night,clear`)
    }

    const counts = await countCategories({
      assetType: asset_type,
      inCategories: req.query.in,
      includeUpcoming: req.query.future,
      v1Freeze: true,
    })
    if (!counts) {
      return sendText(
        reply,
        400,
        `Unsupported asset type: ${escape(asset_type)}.
      Must be: ${Object.keys(asset_types).join('/')}${EXAMPLE_HELP}`
      )
    }

    return reply.code(200).send(counts)
  })
}
