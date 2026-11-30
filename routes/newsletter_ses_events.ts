import '../utils/env.ts'
import type { FastifyInstance } from 'fastify'
import { FieldValue } from 'firebase-admin/firestore'

import firestore from '../firestore.ts'
import {
  COLLECTION,
  SUPPRESSED,
  clearedOnSuppression,
  emailHash,
  guarded,
  isSnsUrl,
  logged,
  moreSevere,
  normaliseEmail,
  rejectGet,
  verifySnsMessage,
} from '../utils/newsletter.ts'
import type { SnsMessage } from '../utils/newsletter.ts'
import { rateLimit } from '../utils/rateLimit.ts'
import { noStore } from '../utils/v2Cache.ts'

// The SES event as it arrives in an SNS notification: `eventType` when it comes from a configuration set's event
// destination, `notificationType` from identity notifications.
interface SesEvent {
  eventType?: string
  notificationType?: string
  bounce?: { bounceType?: string; bouncedRecipients?: { emailAddress?: string }[] }
  complaint?: { complainedRecipients?: { emailAddress?: string }[] }
}

const addressesOf = (list: { emailAddress?: string }[] | undefined) =>
  (list || []).map((r) => r?.emailAddress).filter((a): a is string => typeof a === 'string' && a.length > 0)

// Which addresses to suppress, and as what; null for any event that is not a permanent bounce or a complaint.
const suppressionOf = (event: SesEvent): { status: 'bounced' | 'complained'; addresses: string[] } | null => {
  const kind = event.eventType || event.notificationType
  if (kind === 'Bounce' && event.bounce?.bounceType === 'Permanent') {
    return { status: 'bounced', addresses: addressesOf(event.bounce.bouncedRecipients) }
  }
  if (kind === 'Complaint') {
    return { status: 'complained', addresses: addressesOf(event.complaint?.complainedRecipients) }
  }
  return null
}

const allowedTopics = () => (process.env.NEWSLETTER_SNS_TOPIC_ARN || '').split(/[\s,]+/).filter(Boolean)

// Amazon SNS HTTPS endpoint for the SES configuration set's bounce and complaint events. SNS posts JSON with a
// text/plain content type, so the raw string is parsed here.
export default async function (fastify: FastifyInstance) {
  rejectGet(fastify)

  fastify.post<{ Body: string }>(
    '/',
    guarded('newsletter_ses_events', async (req, reply) => {
      noStore(reply)

      // Before anything is parsed or fetched.
      const limiter = rateLimit(req, { limit: 60, windowMs: 60 * 1000, scope: 'newsletter_ses_events' })
      if (!limiter.allowed) {
        reply.header('Retry-After', String(limiter.retryAfter))
        return reply.code(429).send({ error: 'rate_limited' })
      }

      let msg: SnsMessage
      try {
        msg = JSON.parse(typeof req.body === 'string' ? req.body : '')
        if (!msg || typeof msg !== 'object' || Array.isArray(msg)) throw new Error('not an object')
      } catch {
        return reply.code(400).send({ error: '400 Bad Request', message: 'Bad request.' })
      }

      // Only our own topic is acted on (the signature below covers TopicArn, so it cannot be swapped afterwards). With
      // no allowlist configured the route refuses everything, except when developing locally.
      const topics = allowedTopics()
      if (!topics.length) {
        if (process.env.NODE_ENV !== 'development') {
          logged('topic', '[newsletter_ses_events] NEWSLETTER_SNS_TOPIC_ARN is not set, refusing all messages')
          return reply.code(403).send({ error: '403 Forbidden', message: 'Not configured' })
        }
        logged(
          'topic',
          '[newsletter_ses_events] NEWSLETTER_SNS_TOPIC_ARN is not set, accepting any topic (development)'
        )
      } else if (!topics.includes(msg.TopicArn as string)) {
        return reply.code(403).send({ error: '403 Forbidden', message: 'Unexpected topic' })
      }

      if (!(await verifySnsMessage(msg))) {
        return reply.code(403).send({ error: '403 Forbidden', message: 'Bad signature' })
      }

      if (msg.Type === 'SubscriptionConfirmation') {
        if (!isSnsUrl(msg.SubscribeURL)) return reply.code(403).send({ error: '403 Forbidden', message: 'Bad URL' })
        const res = await fetch(msg.SubscribeURL, { redirect: 'error', signal: AbortSignal.timeout(5000) })
        if (!res.ok) throw new Error(`SubscribeURL answered ${res.status}`)
        console.log('[newsletter_ses_events] Subscription confirmed')
        return reply.code(200).send({ ok: true })
      }

      if (msg.Type === 'Notification') {
        let event: SesEvent
        try {
          event = JSON.parse(msg.Message as string)
        } catch {
          return reply.code(200).send({ ok: true }) // Not an SES event (an SNS test message, say)
        }
        const suppression = event && typeof event === 'object' ? suppressionOf(event) : null
        if (!suppression) return reply.code(200).send({ ok: true })

        const col = firestore().collection(COLLECTION)
        for (const address of new Set(suppression.addresses.map(normaliseEmail))) {
          const snap = await col.where('email_hash', '==', emailHash(address)).get()
          for (const doc of snap.docs) {
            const { status: current, previous_status: previous } = doc.data()
            // The most severe of what the doc already carries (its own status, or the one a pending sign-up would go
            // back to) and this event: a complaint is never downgraded.
            const held = SUPPRESSED.includes(current) ? current : SUPPRESSED.includes(previous) ? previous : undefined
            const status = moreSevere(held, suppression.status)
            if (status === current) continue
            await doc.ref.update({
              ...clearedOnSuppression(),
              status,
              updated_at: new Date(),
              previous_status: FieldValue.delete(),
            })
            console.log(`[newsletter_ses_events] ${doc.id} ${status}`)
          }
        }
      }

      return reply.code(200).send({ ok: true })
    })
  )
}
