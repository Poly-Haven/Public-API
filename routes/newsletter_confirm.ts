import '../utils/env.ts'
import type { FastifyInstance } from 'fastify'
import { FieldValue } from 'firebase-admin/firestore'

import firestore from '../firestore.ts'
import { COLLECTION, guarded, isTokenFormat, rejectGet } from '../utils/newsletter.ts'
import { noStore } from '../utils/v2Cache.ts'

export default async function (fastify: FastifyInstance) {
  rejectGet(fastify)

  fastify.post<{ Body: { token?: unknown } }>(
    '/',
    guarded('newsletter_confirm', async (req, reply) => {
      noStore(reply)
      const token = req.body && typeof req.body === 'object' ? req.body.token : undefined
      if (!isTokenFormat(token)) return reply.code(404).send({ error: 'not_found' })

      const db = firestore()
      const outcome = await db.runTransaction(async (tx) => {
        const snap = await tx.get(db.collection(COLLECTION).where('token', '==', token).limit(1))
        if (snap.empty) return null
        const doc = snap.docs[0]
        const data = doc.data()
        if (data.status === 'active') return { id: doc.id, status: 'active', changed: false }
        if (data.status !== 'pending') return null
        const expires = data.pending_expires_at?.toMillis?.() as number | undefined
        if (expires !== undefined && expires <= Date.now()) return null
        const now = new Date()
        tx.update(doc.ref, {
          status: 'active',
          confirmed_at: now,
          updated_at: now,
          pending_expires_at: FieldValue.delete(),
          confirm_due: FieldValue.delete(),
          previous_status: FieldValue.delete(),
          confirm_attempts: FieldValue.delete(),
          confirm_error: FieldValue.delete(),
        })
        return { id: doc.id, status: 'active', changed: true }
      })

      if (!outcome) return reply.code(404).send({ error: 'not_found' })
      if (outcome.changed) console.log(`[newsletter_confirm] ${outcome.id} confirmed`)
      return reply.code(200).send({ status: 'active' })
    })
  )
}
