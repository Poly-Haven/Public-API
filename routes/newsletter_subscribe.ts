import '../utils/env.ts'
import type { FastifyInstance } from 'fastify'
import validator from 'validator'

import firestore from '../firestore.ts'
import {
  COLLECTION,
  EMAIL_MAX_LENGTH,
  emailHash,
  guarded,
  localeOf,
  logged,
  normaliseEmail,
  pendingSubscribe,
  rejectGet,
  sourceOf,
} from '../utils/newsletter.ts'
import { clientIp, rateLimit } from '../utils/rateLimit.ts'
import { noStore } from '../utils/v2Cache.ts'

interface SubscribeBody {
  email?: unknown
  source?: unknown
  locale?: unknown
  turnstile?: unknown
}

// 'unavailable' when the captcha is not configured outside development: sign-ups must not go unchecked.
const verifyTurnstile = async (token: unknown, ip: string): Promise<boolean | 'unavailable'> => {
  const secret = process.env.TURNSTILE_SECRET
  if (!secret) {
    if (process.env.NODE_ENV !== 'development') {
      logged('turnstile', '[newsletter_subscribe] TURNSTILE_SECRET is not set, refusing sign-ups')
      return 'unavailable'
    }
    logged('turnstile', '[newsletter_subscribe] TURNSTILE_SECRET is not set, skipping the captcha check (development)')
    return true
  }
  if (typeof token !== 'string' || !token || token.length > 2048) return false
  try {
    const form = new URLSearchParams({ secret, response: token })
    if (ip && ip !== 'unknown') form.set('remoteip', ip)
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(5000),
    })
    if (!res.ok) throw new Error(`Turnstile answered ${res.status}`)
    const result = (await res.json()) as { success?: boolean }
    return result.success === true
  } catch (err) {
    console.error('[newsletter_subscribe] Turnstile check failed:', (err as Error).message)
    return false
  }
}

export default async function (fastify: FastifyInstance) {
  rejectGet(fastify)

  fastify.post<{ Body: SubscribeBody }>(
    '/',
    guarded('newsletter_subscribe', async (req, reply) => {
      noStore(reply)
      const body = req.body && typeof req.body === 'object' ? req.body : ({} as SubscribeBody)

      if (typeof body.email !== 'string') return reply.code(400).send({ error: 'invalid_email' })
      const email = normaliseEmail(body.email)
      if (!email || email.length > EMAIL_MAX_LENGTH || !validator.isEmail(email)) {
        return reply.code(400).send({ error: 'invalid_email' })
      }

      const limiter = rateLimit(req, { limit: 5, windowMs: 10 * 60 * 1000, scope: 'newsletter_subscribe' })
      if (!limiter.allowed) {
        reply.header('Retry-After', String(limiter.retryAfter))
        return reply.code(429).send({ error: 'rate_limited' })
      }

      const captcha = await verifyTurnstile(body.turnstile, clientIp(req))
      if (captcha === 'unavailable') return reply.code(503).send({ error: 'unavailable' })
      if (!captcha) return reply.code(403).send({ error: 'captcha' })

      const source = sourceOf(body.source)
      const locale = localeOf(body.locale)
      const hash = emailHash(email)
      const db = firestore()
      const col = db.collection(COLLECTION)

      // One transaction for the lookup and the write, so two simultaneous sign-ups cannot create two docs.
      const { outcome } = await db.runTransaction((tx) => pendingSubscribe(tx, col, { email, hash, source, locale }))
      console.log(`[newsletter_subscribe] ${outcome}`)
      return reply.code(200).send({ ok: true })
    })
  )
}
