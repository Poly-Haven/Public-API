import '../utils/env.ts'
import type { FastifyInstance } from 'fastify'
import { FieldValue } from 'firebase-admin/firestore'
import validator from 'validator'

import firestore from '../firestore.ts'
import {
  COLLECTION,
  CONSENT_VERSION,
  EMAIL_MAX_LENGTH,
  SUPPRESSED,
  accountKey,
  emailHash,
  encryptEmail,
  guarded,
  keyMatches,
  localeOf,
  newToken,
  normaliseEmail,
  pendingSubscribe,
  rejectGet,
  unsubscribedFields,
} from '../utils/newsletter.ts'
import { noStore } from '../utils/v2Cache.ts'

interface AccountBody {
  email?: unknown
  key?: unknown
  action?: unknown
  verified?: unknown
  locale?: unknown
}

// Server to server: polyhaven.com's account page forwards the logged-in user's verified address, signed with
// PATRON_INFO_KEY. Subscribing here is an explicit opt-in by a verified address, so it skips the confirmation email.
export default async function (fastify: FastifyInstance) {
  rejectGet(fastify)

  fastify.post<{ Body: AccountBody }>(
    '/',
    guarded('newsletter_account', async (req, reply) => {
      noStore(reply)
      const body = req.body && typeof req.body === 'object' ? req.body : ({} as AccountBody)
      const { action } = body

      if (typeof body.email !== 'string' || typeof body.key !== 'string') {
        return reply.code(400).send({ error: '400 Bad Request', message: 'Bad request.' })
      }
      const email = normaliseEmail(body.email)
      if (!email || email.length > EMAIL_MAX_LENGTH || !validator.isEmail(email)) {
        return reply.code(400).send({ error: 'invalid_email' })
      }
      if (action !== 'status' && action !== 'subscribe' && action !== 'unsubscribe') {
        return reply.code(400).send({ error: '400 Bad Request', message: 'Unknown action.' })
      }
      if (!keyMatches(body.key, accountKey(email))) {
        return reply.code(403).send({ error: '403 Forbidden', message: 'Incorrect key' })
      }

      const db = firestore()
      const col = db.collection(COLLECTION)
      const hash = emailHash(email)

      if (action === 'status') {
        const snap = await col.where('email_hash', '==', hash).limit(1).get()
        const status = snap.empty ? undefined : snap.docs[0].data().status
        return reply.code(200).send({ status: status === 'active' || status === 'pending' ? status : 'none' })
      }

      if (action === 'unsubscribe') {
        const snap = await col.where('email_hash', '==', hash).limit(1).get()
        if (!snap.empty) {
          // Only a live sign-up: a bounced or complained address stays on record as such.
          const status = snap.docs[0].data().status
          if (status === 'active' || status === 'pending') {
            await snap.docs[0].ref.update(unsubscribedFields())
            console.log(`[newsletter_account] ${snap.docs[0].id} unsubscribed`)
          }
        }
        return reply.code(200).send({ ok: true, status: 'none' })
      }

      const locale = localeOf(body.locale)
      if (body.verified !== true) {
        // The address is not known to be the account holder's, so it is confirmed like a public sign-up (no captcha:
        // the caller is the site's own server).
        const { outcome, status } = await db.runTransaction((tx) =>
          pendingSubscribe(tx, col, { email, hash, source: 'account', locale })
        )
        console.log(`[newsletter_account] ${outcome}`)
        return reply.code(200).send({ ok: true, status })
      }
      const outcome = await db.runTransaction(async (tx) => {
        const snap = await tx.get(col.where('email_hash', '==', hash).limit(1))
        const now = new Date()

        if (snap.empty) {
          const ref = col.doc()
          tx.set(ref, {
            email: encryptEmail(email),
            email_hash: hash,
            status: 'active',
            token: newToken(),
            source: 'account',
            locale: locale || 'en',
            consent_version: CONSENT_VERSION,
            created_at: now,
            updated_at: now,
            confirmed_at: now,
          })
          return `${ref.id} created`
        }

        const doc = snap.docs[0]
        const data = doc.data()
        if (data.status === 'active') return `${doc.id} already active`

        const update: Record<string, unknown> = {
          status: 'active',
          source: 'account',
          consent_version: CONSENT_VERSION,
          email: encryptEmail(email),
          confirmed_at: now,
          updated_at: now,
          pending_expires_at: FieldValue.delete(),
          confirm_due: FieldValue.delete(),
          previous_status: FieldValue.delete(),
          confirm_attempts: FieldValue.delete(),
          confirm_error: FieldValue.delete(),
        }
        // A suppressed doc has no token any more; a pending one keeps the one a confirmation email may carry.
        if (SUPPRESSED.includes(data.status) || !data.token) update.token = newToken()
        if (locale) update.locale = locale
        tx.update(doc.ref, update)
        return `${doc.id} activated from ${data.status}`
      })

      console.log(`[newsletter_account] ${outcome}`)
      return reply.code(200).send({ ok: true, status: 'active' })
    })
  )
}
