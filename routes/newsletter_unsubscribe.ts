import '../utils/env.ts'
import type { FastifyInstance } from 'fastify'

import firestore from '../firestore.ts'
import { COLLECTION, guarded, isTokenFormat, rejectGet, unsubscribedFields } from '../utils/newsletter.ts'
import { noStore } from '../utils/v2Cache.ts'

interface UnsubscribeRequest {
  Body: { token?: unknown }
  Querystring: { t?: unknown }
}

export default async function (fastify: FastifyInstance) {
  rejectGet(fastify)

  // The token is in the query (`t`, as in the List-Unsubscribe header) or the JSON body. A mail client's RFC 8058
  // one-click request is a form-encoded POST (List-Unsubscribe=One-Click) to the header's URL: the body parser
  // skips every content type but JSON on this mount (see utils/http.ts), so it arrives as {} and only the query
  // is read. Always answers 200, so the response says nothing about whether a token exists.
  fastify.post<UnsubscribeRequest>(
    '/',
    guarded('newsletter_unsubscribe', async (req, reply) => {
      noStore(reply)
      const fromQuery = typeof req.query?.t === 'string' ? req.query.t : undefined
      const fromBody = req.body && typeof req.body === 'object' ? req.body.token : undefined
      const token = isTokenFormat(fromQuery) ? fromQuery : fromBody

      if (isTokenFormat(token)) {
        const db = firestore()
        const snap = await db.collection(COLLECTION).where('token', '==', token).limit(1).get()
        if (!snap.empty && snap.docs[0].data().status !== 'unsubscribed') {
          await snap.docs[0].ref.update(unsubscribedFields())
          console.log(`[newsletter_unsubscribe] ${snap.docs[0].id} unsubscribed`)
        }
      }

      return reply.code(200).send({ ok: true })
    })
  )
}
