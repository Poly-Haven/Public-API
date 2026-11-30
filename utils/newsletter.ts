// Shared helpers for the newsletter routes (newsletter_*.ts): address normalisation, the keyed hash and the
// encryption of a subscriber's address, tokens, and the in-house verification of Amazon SNS messages.
//
// Subscribers live in the Firestore collection `newsletter_subscribers`, looked up by `email_hash`. The address is
// stored encrypted with the same scheme as admin's utils/stringEncryption.ts (which decrypts it when sending), and
// deleted on unsubscribe, bounce and complaint: the hash alone stays behind as the suppression record.
import '../utils/env.ts'
import crypto from 'node:crypto'
import { FieldValue } from 'firebase-admin/firestore'
import type { CollectionReference, Transaction } from 'firebase-admin/firestore'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'

import { noStore } from './v2Cache.ts'

const COLLECTION = 'newsletter_subscribers'
const CONSENT_VERSION = '2026-12'
const EMAIL_MAX_LENGTH = 254
const PENDING_DAYS = 7

type Status = 'pending' | 'active' | 'unsubscribed' | 'bounced' | 'complained'
const SUPPRESSED: Status[] = ['unsubscribed', 'bounced', 'complained']

const SOURCES = ['footer', 'newsletter_page', 'after_download', 'account']

const normaliseEmail = (email: string) => email.trim().toLowerCase()

// A known sign-up source, or 'unknown'.
const sourceOf = (source: unknown) => (typeof source === 'string' && SOURCES.includes(source) ? source : 'unknown')

// A short language tag such as en, pt-BR or zh-Hans; anything else is ignored.
const localeOf = (locale: unknown): string | null =>
  typeof locale === 'string' && /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})?$/.test(locale) ? locale : null

const hmac = (input: string) => crypto.createHmac('sha256', process.env.PATRON_INFO_KEY!).update(input).digest('hex')

// The lookup key of a subscriber, so the collection can be queried without holding the address in the clear.
const emailHash = (normalised: string) => hmac('newsletter:' + normalised)

// What polyhaven.com's server signs when it forwards a logged-in user's verified address to newsletter_account.
const accountKey = (normalised: string) => hmac('newsletter-account:' + normalised)

const keyMatches = (given: unknown, expected: string) => {
  if (typeof given !== 'string') return false
  const a = Buffer.from(given)
  const b = Buffer.from(expected)
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

// aes-256-ctr, the first 32 characters of PATRON_INFO_KEY as the key, a random IV: admin's stringEncryption.ts.
const encryptEmail = (text: string) => {
  const iv = crypto.randomBytes(16)
  const cipher = crypto.createCipheriv('aes-256-ctr', process.env.PATRON_INFO_KEY!.substring(0, 32), iv)
  const encrypted = Buffer.concat([cipher.update(text), cipher.final()])
  return { iv: iv.toString('hex'), content: encrypted.toString('hex') }
}

const decryptEmail = (hash: { iv: string; content: string }) => {
  const decipher = crypto.createDecipheriv(
    'aes-256-ctr',
    process.env.PATRON_INFO_KEY!.substring(0, 32),
    Buffer.from(hash.iv, 'hex')
  )
  return Buffer.concat([decipher.update(Buffer.from(hash.content, 'hex')), decipher.final()]).toString()
}

const newToken = () => crypto.randomBytes(32).toString('base64url')
const isTokenFormat = (token: unknown): token is string =>
  typeof token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(token)

// The fields that make a doc a live sign-up (something to send to, or something waiting on). Cleared whenever a
// subscriber stops being one.
const clearedOnSuppression = () => ({
  email: FieldValue.delete(),
  token: FieldValue.delete(),
  confirm_due: FieldValue.delete(),
  pending_expires_at: FieldValue.delete(),
})

// What an unsubscribe writes: the address and token go, the hash stays as the suppression record.
const unsubscribedFields = () => {
  const now = new Date()
  return {
    ...clearedOnSuppression(),
    status: 'unsubscribed',
    unsubscribed_at: now,
    updated_at: now,
    previous_status: FieldValue.delete(),
    confirm_attempts: FieldValue.delete(),
    confirm_error: FieldValue.delete(),
  }
}

// A complaint outranks a bounce, which outranks an unsubscribe.
const SEVERITY: Record<string, number> = { unsubscribed: 1, bounced: 2, complained: 3 }
const moreSevere = (a: string | undefined, b: string) =>
  (SEVERITY[a as string] || 0) > SEVERITY[b] ? (a as string) : b

const pendingExpiry = () => new Date(Date.now() + PENDING_DAYS * 24 * 60 * 60 * 1000)

// A confirmation email is re-sent at most this often, and this many times in a day.
const RESEND_MIN_GAP_MS = 10 * 60 * 1000
const RESEND_DAY_MS = 24 * 60 * 60 * 1000
const RESEND_MAX_PER_DAY = 3

const toMillis = (value: unknown): number => {
  if (value instanceof Date) return value.getTime()
  const ts = value as { toMillis?: () => number } | undefined
  return typeof ts?.toMillis === 'function' ? ts.toMillis() : 0
}

interface PendingSubscribe {
  email: string
  hash: string
  source: string
  locale: string | null
}

/**
 * The sign-up state machine, inside the caller's transaction (so two simultaneous sign-ups cannot create two docs):
 * no doc -> pending with a confirmation due; pending -> re-armed within the throttle; unsubscribed, bounced or
 * complained -> pending again, remembering what it was; active -> untouched. `status` is what the address is now.
 */
const pendingSubscribe = async (
  tx: Transaction,
  col: CollectionReference,
  { email, hash, source, locale }: PendingSubscribe,
  nowMs = Date.now()
): Promise<{ outcome: string; status: 'pending' | 'active' }> => {
  const snap = await tx.get(col.where('email_hash', '==', hash).limit(1))
  const now = new Date(nowMs)

  if (snap.empty) {
    const ref = col.doc()
    tx.set(ref, {
      email: encryptEmail(email),
      email_hash: hash,
      status: 'pending',
      token: newToken(),
      source,
      locale: locale || 'en',
      consent_version: CONSENT_VERSION,
      created_at: now,
      updated_at: now,
      confirm_due: true,
      confirm_rearms: [nowMs],
      pending_expires_at: pendingExpiry(),
    })
    return { outcome: `${ref.id} created`, status: 'pending' }
  }

  const doc = snap.docs[0]
  const data = doc.data()

  if (data.status === 'pending') {
    // Re-arm the confirmation email, within the throttle.
    const rearms = ((data.confirm_rearms as number[] | undefined) || []).filter((t) => nowMs - t < RESEND_DAY_MS)
    const last = Math.max(toMillis(data.confirm_last_sent_at), ...rearms, 0)
    if (nowMs - last < RESEND_MIN_GAP_MS || rearms.length >= RESEND_MAX_PER_DAY)
      return { outcome: `${doc.id} throttled`, status: 'pending' }
    const update: Record<string, unknown> = {
      confirm_due: true,
      confirm_attempts: FieldValue.delete(),
      confirm_error: FieldValue.delete(),
      confirm_rearms: [...rearms, nowMs],
      updated_at: now,
    }
    // The original expiry stands, so a flood against one address ends when its pending doc expires.
    if (!data.pending_expires_at) update.pending_expires_at = pendingExpiry()
    if (locale) update.locale = locale
    tx.update(doc.ref, update)
    return { outcome: `${doc.id} rearmed`, status: 'pending' }
  }

  if (SUPPRESSED.includes(data.status)) {
    // A fresh opt-in from someone who had left (or whose address had failed): back to pending, and if they never
    // confirm, admin's expiry puts the old status back.
    tx.update(doc.ref, {
      previous_status: data.status,
      status: 'pending',
      token: newToken(),
      email: encryptEmail(email),
      confirm_due: true,
      confirm_attempts: FieldValue.delete(),
      confirm_error: FieldValue.delete(),
      confirm_rearms: [nowMs],
      pending_expires_at: pendingExpiry(),
      source,
      consent_version: CONSENT_VERSION,
      ...(locale ? { locale } : {}),
      updated_at: now,
    })
    return { outcome: `${doc.id} restarted from ${data.status}`, status: 'pending' }
  }

  return { outcome: `${doc.id} already active`, status: 'active' }
}

// These routes are POST only. A GET (link scanners, curious browsers) gets a 405 that no cache keeps.
const rejectGet = (fastify: FastifyInstance) => {
  fastify.get('/', async (req, reply) => {
    noStore(reply)
    return reply.code(405).header('Allow', 'POST').send({ error: 'method_not_allowed' })
  })
}

// Runs a route handler so that anything it throws (Firestore, the network) answers a JSON 500 that no cache keeps,
// instead of the app's HTML error page. Only the error's name and code are logged: messages can carry the data.
const guarded = <H extends (req: any, reply: FastifyReply) => Promise<unknown>>(tag: string, handler: H): H =>
  (async (req: FastifyRequest, reply: FastifyReply) => {
    try {
      return await handler(req, reply)
    } catch (err) {
      const e = err as { name?: string; code?: unknown }
      console.error(`[${tag}] ${e?.name || 'Error'} ${e?.code ?? ''}`.trim())
      noStore(reply)
      return reply.code(500).send({ error: 'server_error' })
    }
  }) as unknown as H

const logged = (() => {
  const seen = new Set<string>()
  return (key: string, message: string) => {
    if (seen.has(key)) return
    seen.add(key)
    console.warn(message)
  }
})()

// ---------------------------------------------------------------------------------------------------------------
// Amazon SNS signature verification (SES bounce and complaint notifications arrive through SNS)

const SNS_HOST = /^sns\.[a-z]{2}(-gov)?-[a-z]+-\d\.amazonaws\.com$/
// SNS signs with a certificate issued to sns.amazonaws.com.
const SNS_CERT_HOST = 'sns.amazonaws.com'
const SNS_MAX_AGE_MS = 24 * 60 * 60 * 1000

interface SnsMessage {
  Type?: string
  MessageId?: string
  TopicArn?: string
  Subject?: string
  Message?: string
  Timestamp?: string
  Token?: string
  SubscribeURL?: string
  SignatureVersion?: string
  Signature?: string
  SigningCertURL?: string
  [field: string]: unknown
}

// The fields that were signed, in the order AWS signs them; a field that is absent (Subject, mostly) is skipped.
const SNS_SIGNED_FIELDS: Record<string, string[]> = {
  Notification: ['Message', 'MessageId', 'Subject', 'Timestamp', 'TopicArn', 'Type'],
  SubscriptionConfirmation: ['Message', 'MessageId', 'SubscribeURL', 'Timestamp', 'Token', 'TopicArn', 'Type'],
  UnsubscribeConfirmation: ['Message', 'MessageId', 'SubscribeURL', 'Timestamp', 'Token', 'TopicArn', 'Type'],
}

/** The string SNS signed: each signed field as `Name\nValue\n`. Null for a message type that has no signature. */
const snsCanonicalString = (msg: SnsMessage): string | null => {
  const fields = SNS_SIGNED_FIELDS[msg.Type as string]
  if (!fields) return null
  let out = ''
  for (const name of fields) {
    const value = msg[name]
    if (value === undefined || value === null) {
      if (name === 'Subject') continue
      return null
    }
    out += name + '\n' + String(value) + '\n'
  }
  return out
}

/** True for https://sns.<region>.amazonaws.com/... with nothing odd in the authority. */
const isSnsUrl = (value: unknown): value is string => {
  if (typeof value !== 'string') return false
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return false
  }
  return url.protocol === 'https:' && SNS_HOST.test(url.hostname) && !url.port && !url.username && !url.password
}

// Certificates that have verified a signature, by URL. Only those are kept, so junk messages cannot evict the real one.
const certCache = new Map<string, string>()
const CERT_CACHE_MAX = 20

const fetchCert = async (url: string) => {
  const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(5000) })
  if (!res.ok) throw new Error(`Certificate fetch answered ${res.status}`)
  return res.text()
}

/** The certificate's public key if it is for sns.amazonaws.com and valid at `now`; otherwise null. */
const snsCertKey = (pem: string, now: number) => {
  try {
    const cert = new crypto.X509Certificate(pem)
    if (!cert.checkHost(SNS_CERT_HOST)) return null
    if (now < Date.parse(cert.validFrom) || now > Date.parse(cert.validTo)) return null
    return cert.publicKey
  } catch {
    return null
  }
}

/**
 * Verifies an SNS message: signature version 2 only (SHA256withRSA), a Timestamp within the last day, and a
 * signature that checks out against the certificate it names, which must be hosted by SNS and issued to it.
 */
const verifySnsMessage = async (
  msg: SnsMessage,
  getCert: (url: string) => Promise<string> = fetchCert,
  now = Date.now()
) => {
  if (!isSnsUrl(msg.SigningCertURL) || typeof msg.Signature !== 'string' || msg.SignatureVersion !== '2') return false
  const sent = Date.parse(msg.Timestamp as string)
  if (!(now - sent <= SNS_MAX_AGE_MS) || sent - now > 60 * 60 * 1000) return false
  const canonical = snsCanonicalString(msg)
  if (canonical === null) return false
  try {
    const cached = certCache.get(msg.SigningCertURL)
    const pem = cached ?? (await getCert(msg.SigningCertURL))
    const key = snsCertKey(pem, now)
    if (!key) return false
    const ok = crypto.createVerify('RSA-SHA256').update(canonical, 'utf8').verify(key, msg.Signature, 'base64')
    if (ok && !cached) {
      if (certCache.size >= CERT_CACHE_MAX) certCache.delete(certCache.keys().next().value as string)
      certCache.set(msg.SigningCertURL, pem)
    }
    return ok
  } catch (err) {
    console.error('[newsletter_ses_events] Could not verify SNS signature:', (err as Error).name)
    return false
  }
}

export {
  COLLECTION,
  CONSENT_VERSION,
  EMAIL_MAX_LENGTH,
  SUPPRESSED,
  accountKey,
  clearedOnSuppression,
  decryptEmail,
  emailHash,
  encryptEmail,
  guarded,
  isSnsUrl,
  isTokenFormat,
  keyMatches,
  localeOf,
  logged,
  moreSevere,
  newToken,
  normaliseEmail,
  pendingExpiry,
  pendingSubscribe,
  rejectGet,
  snsCanonicalString,
  snsCertKey,
  sourceOf,
  unsubscribedFields,
  verifySnsMessage,
}
export type { SnsMessage, Status }
