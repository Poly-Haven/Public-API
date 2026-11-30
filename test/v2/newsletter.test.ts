import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { before, describe, it } from 'node:test'
import Fastify from 'fastify'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { addBodyParsers } from '../../utils/http.ts'
import { rateLimit } from '../../utils/rateLimit.ts'

// The newsletter routes' pure helpers, and the request paths that answer before any Firestore or network call.
// Deliberately not built on fixtures.ts getApp(): that boots the whole app against production Firestore. Here the
// routes are mounted on a bare Fastify instance, and every case below returns before a handler reaches firestore().

process.env.PATRON_INFO_KEY ||= 'k'.repeat(48)
process.env.NODE_ENV = 'production'
delete process.env.NEWSLETTER_SNS_TOPIC_ARN
const {
  accountKey,
  decryptEmail,
  emailHash,
  encryptEmail,
  isSnsUrl,
  isTokenFormat,
  keyMatches,
  moreSevere,
  newToken,
  normaliseEmail,
  pendingSubscribe,
  snsCanonicalString,
  snsCertKey,
  verifySnsMessage,
} = await import('../../utils/newsletter.ts')

describe('helpers', () => {
  it('normalises and hashes the address with a keyed HMAC', () => {
    assert.equal(normaliseEmail('  Foo@Example.COM '), 'foo@example.com')
    const expected = crypto
      .createHmac('sha256', process.env.PATRON_INFO_KEY!)
      .update('newsletter:foo@example.com')
      .digest('hex')
    assert.equal(emailHash('foo@example.com'), expected)
    assert.notEqual(accountKey('foo@example.com'), emailHash('foo@example.com'))
    assert.ok(keyMatches(accountKey('foo@example.com'), accountKey('foo@example.com')))
    assert.ok(!keyMatches(accountKey('foo@example.com'), accountKey('bar@example.com')))
    assert.ok(!keyMatches('short', accountKey('foo@example.com')))
    assert.ok(!keyMatches(undefined, accountKey('foo@example.com')))
  })

  it('encrypts so that admin stringEncryption.ts decrypts it', () => {
    const enc = encryptEmail('foo@example.com')
    assert.match(enc.iv, /^[0-9a-f]{32}$/)
    // admin's decrypt(), verbatim
    const decipher = crypto.createDecipheriv(
      'aes-256-ctr',
      process.env.PATRON_INFO_KEY!.substring(0, 32),
      Buffer.from(enc.iv, 'hex')
    )
    const adminDecrypted = Buffer.concat([
      decipher.update(Buffer.from(enc.content, 'hex')),
      decipher.final(),
    ]).toString()
    assert.equal(adminDecrypted, 'foo@example.com')
    assert.equal(decryptEmail(enc), 'foo@example.com')
    assert.notEqual(encryptEmail('foo@example.com').content, enc.content) // random IV
  })

  it('makes 43 character base64url tokens and rejects anything else', () => {
    const token = newToken()
    assert.equal(token.length, 43)
    assert.ok(isTokenFormat(token))
    for (const bad of ['', 'abc', token + 'a', token.slice(1) + '+', token.slice(1) + '=', 42, null, undefined, {}]) {
      assert.ok(!isTokenFormat(bad), String(bad))
    }
  })

  it('ranks a complaint above a bounce above an unsubscribe', () => {
    assert.equal(moreSevere('complained', 'bounced'), 'complained')
    assert.equal(moreSevere('bounced', 'complained'), 'complained')
    assert.equal(moreSevere('unsubscribed', 'bounced'), 'bounced')
    assert.equal(moreSevere(undefined, 'bounced'), 'bounced')
    assert.equal(moreSevere('bounced', 'bounced'), 'bounced')
  })

  it('accepts only https://sns.<region>.amazonaws.com URLs', () => {
    assert.ok(isSnsUrl('https://sns.eu-west-1.amazonaws.com/SimpleNotificationService-abc.pem'))
    assert.ok(isSnsUrl('https://sns.us-gov-west-1.amazonaws.com/x.pem'))
    for (const bad of [
      'http://sns.eu-west-1.amazonaws.com/x.pem',
      'https://sns.eu-west-1.amazonaws.com.evil.example/x.pem',
      'https://evil.example/sns.eu-west-1.amazonaws.com/x.pem',
      'https://sns.eu-west-1.amazonaws.com:8443/x.pem',
      'https://user@sns.eu-west-1.amazonaws.com/x.pem',
      'https://s3.eu-west-1.amazonaws.com/x.pem',
      'https://sns.amazonaws.com/x.pem',
      'https://sns.evil-west-1.amazonaws.com/x.pem',
      'https://sns.eu-west-1.amazonaws.com.cn/x.pem',
      'not a url',
      undefined,
    ]) {
      assert.ok(!isSnsUrl(bad), String(bad))
    }
  })
})

describe('SNS signatures', () => {
  const topic = 'arn:aws:sns:eu-west-1:123456789012:example'
  const url = 'https://sns.eu-west-1.amazonaws.com/SimpleNotificationService-abc.pem'
  const notification = (timestamp: string) => ({
    Type: 'Notification',
    MessageId: '22b80b92-fdea-4c2c-8f9d-bdfb0c7bf324',
    TopicArn: topic,
    Subject: 'My First Message',
    Message: 'Hello world!',
    Timestamp: timestamp,
  })
  const confirmation = {
    Type: 'SubscriptionConfirmation',
    MessageId: '165545c9-2a5c-472c-8df2-7ff2be2b3b1b',
    Token: 'abc',
    TopicArn: topic,
    Message: 'You have chosen to subscribe',
    SubscribeURL: 'https://sns.eu-west-1.amazonaws.com/?Action=ConfirmSubscription&Token=abc',
    Timestamp: '2012-04-26T20:45:04.751Z',
  }

  it('builds the canonical strings in the documented order', () => {
    const n = notification('2012-05-02T00:54:06.655Z')
    assert.equal(
      snsCanonicalString(n),
      'Message\nHello world!\nMessageId\n22b80b92-fdea-4c2c-8f9d-bdfb0c7bf324\nSubject\nMy First Message\n' +
        'Timestamp\n2012-05-02T00:54:06.655Z\nTopicArn\narn:aws:sns:eu-west-1:123456789012:example\nType\nNotification\n'
    )
    const { Subject, ...noSubject } = n
    assert.ok(!snsCanonicalString(noSubject)!.includes('Subject'))
    assert.equal(
      snsCanonicalString(confirmation),
      'Message\nYou have chosen to subscribe\nMessageId\n165545c9-2a5c-472c-8df2-7ff2be2b3b1b\n' +
        'SubscribeURL\nhttps://sns.eu-west-1.amazonaws.com/?Action=ConfirmSubscription&Token=abc\n' +
        'Timestamp\n2012-04-26T20:45:04.751Z\nToken\nabc\nTopicArn\narn:aws:sns:eu-west-1:123456789012:example\n' +
        'Type\nSubscriptionConfirmation\n'
    )
    assert.equal(snsCanonicalString({ Type: 'Other' }), null)
    assert.equal(snsCanonicalString({ ...confirmation, Token: undefined }), null)
  })

  // Certificates need the openssl binary to make; without it these cases are skipped, not failed.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sns-test-'))
  const makeCert = (name: string, cn: string) => {
    try {
      const key = path.join(dir, name + '.key')
      const crt = path.join(dir, name + '.crt')
      execFileSync(
        'openssl',
        ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', crt, '-subj', '/CN=' + cn].concat([
          '-addext',
          'subjectAltName=DNS:' + cn,
          '-days',
          '30',
        ]),
        { stdio: 'ignore' }
      )
      return { key: fs.readFileSync(key, 'utf8'), pem: fs.readFileSync(crt, 'utf8') }
    } catch {
      return null
    }
  }
  const good = makeCert('good', 'sns.amazonaws.com')
  const wrongHost = makeCert('wrong', 'example.com')
  const sign = (key: string, algorithm: string, msg: ReturnType<typeof notification>) =>
    crypto.createSign(algorithm).update(snsCanonicalString(msg)!, 'utf8').sign(key, 'base64')

  it('verifies version 2 and rejects everything else', { skip: !good && 'openssl not available' }, async () => {
    const now = Date.now()
    const msg = notification(new Date(now - 60_000).toISOString())
    const v2 = { ...msg, SignatureVersion: '2', SigningCertURL: url, Signature: sign(good!.key, 'RSA-SHA256', msg) }
    const getCert = async () => good!.pem
    assert.equal(await verifySnsMessage(v2, getCert, now), true)
    // version 1 is refused outright, even with a correct SHA1 signature
    const v1 = { ...msg, SignatureVersion: '1', SigningCertURL: url, Signature: sign(good!.key, 'RSA-SHA1', msg) }
    assert.equal(await verifySnsMessage(v1, getCert, now), false)
    assert.equal(await verifySnsMessage({ ...v2, Message: 'Hello world?' }, getCert, now), false)
    assert.equal(await verifySnsMessage({ ...v2, SigningCertURL: 'https://evil.example/x.pem' }, getCert, now), false)
    assert.equal(await verifySnsMessage({ ...v2, Signature: undefined }, getCert, now), false)
  })

  it('rejects a stale or far-future Timestamp before fetching anything', async () => {
    let fetched = 0
    const getCert = async () => {
      fetched++
      return ''
    }
    const now = Date.now()
    for (const ts of [
      new Date(now - 25 * 3600_000).toISOString(),
      new Date(now + 2 * 3600_000).toISOString(),
      'junk',
    ]) {
      const msg = { ...notification(ts), SignatureVersion: '2', SigningCertURL: url, Signature: 'AAAA' }
      assert.equal(await verifySnsMessage(msg, getCert, now), false, ts)
    }
    assert.equal(fetched, 0)
  })

  it(
    'requires a certificate for sns.amazonaws.com that is currently valid',
    { skip: !good && 'openssl not available' },
    () => {
      const now = Date.now()
      assert.ok(snsCertKey(good!.pem, now))
      assert.equal(snsCertKey(wrongHost!.pem, now), null)
      assert.equal(snsCertKey(good!.pem, now + 365 * 24 * 3600_000), null) // expired
      assert.equal(snsCertKey(good!.pem, now - 24 * 3600_000), null) // not yet valid
      assert.equal(snsCertKey('not a certificate', now), null)
    }
  )

  it('does not cache certificates that failed to verify', { skip: !good && 'openssl not available' }, async () => {
    const now = Date.now()
    const msg = notification(new Date(now).toISOString())
    // its own URL: the cache is keyed by it, and the earlier test has already cached the shared one
    const forged = {
      ...msg,
      SignatureVersion: '2',
      SigningCertURL: 'https://sns.eu-west-2.amazonaws.com/other.pem',
      Signature: 'AAAA',
    }
    let fetched = 0
    const getCert = async () => {
      fetched++
      return good!.pem
    }
    assert.equal(await verifySnsMessage(forged, getCert, now), false)
    assert.equal(await verifySnsMessage(forged, getCert, now), false)
    assert.equal(fetched, 2) // fetched again: the failed one was not kept
    const valid = { ...forged, Signature: sign(good!.key, 'RSA-SHA256', msg) }
    assert.equal(await verifySnsMessage(valid, getCert, now), true)
    assert.equal(await verifySnsMessage(valid, getCert, now), true)
    assert.equal(fetched, 3) // the verified one is cached
  })
})

describe('pendingSubscribe (the shared sign-up state machine, on a stubbed transaction)', () => {
  // A collection and transaction that hold one optional existing doc and record the writes.
  const stub = (existing?: Record<string, unknown>) => {
    const writes: { op: string; data: Record<string, any> }[] = []
    const ref = { id: 'doc1' }
    const col = { where: () => ({ limit: () => ({}) }), doc: () => ({ id: 'new1' }) }
    const tx = {
      get: async () => ({ empty: !existing, docs: existing ? [{ id: 'doc1', ref, data: () => existing }] : [] }),
      set: (_r: unknown, data: Record<string, any>) => writes.push({ op: 'set', data }),
      update: (_r: unknown, data: Record<string, any>) => writes.push({ op: 'update', data }),
    }
    return { writes, col: col as any, tx: tx as any }
  }
  const input = { email: 'a@example.com', hash: emailHash('a@example.com'), source: 'account', locale: 'fr' }

  it('no doc: creates a pending sign-up with a confirmation due', async () => {
    const { writes, tx, col } = stub()
    const res = await pendingSubscribe(tx, col, input)
    assert.equal(res.status, 'pending')
    assert.equal(writes[0].op, 'set')
    assert.equal(writes[0].data.status, 'pending')
    assert.equal(writes[0].data.confirm_due, true)
    assert.equal(writes[0].data.source, 'account')
    assert.equal(decryptEmail(writes[0].data.email), 'a@example.com')
  })

  it('suppressed doc: back to pending, remembering what it was', async () => {
    const { writes, tx, col } = stub({ status: 'unsubscribed' })
    const res = await pendingSubscribe(tx, col, input)
    assert.equal(res.status, 'pending')
    assert.equal(writes[0].data.previous_status, 'unsubscribed')
    assert.equal(writes[0].data.status, 'pending')
    assert.equal(writes[0].data.confirm_due, true)
  })

  it('pending doc: re-armed once, then throttled; active doc: untouched', async () => {
    const old = [Date.now() - 3600_000]
    const a = stub({ status: 'pending', confirm_rearms: old })
    assert.equal((await pendingSubscribe(a.tx, a.col, input)).status, 'pending')
    assert.equal(a.writes[0].data.confirm_due, true)
    assert.equal(a.writes[0].data.confirm_rearms.length, 2)
    const b = stub({ status: 'pending', confirm_rearms: [Date.now() - 60_000] })
    assert.equal((await pendingSubscribe(b.tx, b.col, input)).status, 'pending')
    assert.equal(b.writes.length, 0) // within 10 minutes of the last one
    const c = stub({ status: 'active' })
    assert.equal((await pendingSubscribe(c.tx, c.col, input)).status, 'active')
    assert.equal(c.writes.length, 0)
  })
})

describe('rateLimit scope', () => {
  const req = (ip: string) => ({ headers: { 'cf-connecting-ip': ip } }) as unknown as FastifyRequest

  it('gives a scoped route its own bucket and window', () => {
    const opts = { limit: 5, windowMs: 10 * 60 * 1000, scope: 'newsletter_test' }
    for (let i = 0; i < 5; i++) assert.ok(rateLimit(req('198.51.100.20'), opts).allowed)
    const sixth = rateLimit(req('198.51.100.20'), opts)
    assert.equal(sixth.allowed, false)
    assert.ok(sixth.retryAfter > 500 && sixth.retryAfter <= 600)
    assert.ok(rateLimit(req('198.51.100.20')).allowed) // the default bucket is untouched
    assert.ok(rateLimit(req('198.51.100.21'), opts).allowed) // another IP
  })
})

describe('routes, before Firestore (bare Fastify, no app boot)', () => {
  let app: FastifyInstance
  before(async () => {
    app = Fastify({ logger: false, routerOptions: { ignoreTrailingSlash: true } })
    addBodyParsers(app)
    for (const name of ['subscribe', 'confirm', 'unsubscribe', 'account', 'ses_events']) {
      const mod = await import(`../../routes/newsletter_${name}.ts`)
      app.register(mod.default, { prefix: '/newsletter_' + name })
    }
    await app.ready()
  })

  const post = (url: string, payload: unknown, headers: Record<string, string> = {}) =>
    app.inject({ method: 'POST', url, payload: payload as string, headers })

  it('answers GET with an uncached 405', async () => {
    for (const name of ['subscribe', 'confirm', 'unsubscribe', 'account', 'ses_events']) {
      const res = await app.inject({ method: 'GET', url: `/newsletter_${name}` })
      assert.equal(res.statusCode, 405, name)
      assert.equal(res.headers['cache-control'], 'no-store', name)
    }
  })

  it('subscribe: 400 invalid_email, uncached', async () => {
    for (const body of [{}, { email: 'nope' }, { email: 42 }, { email: 'a'.repeat(250) + '@example.com' }]) {
      const res = await post('/newsletter_subscribe', body)
      assert.equal(res.statusCode, 400)
      assert.deepEqual(res.json(), { error: 'invalid_email' })
      assert.equal(res.headers['cache-control'], 'no-store')
    }
  })

  it('subscribe: 503 unavailable, not a skipped check, when Turnstile is unconfigured outside development', async () => {
    delete process.env.TURNSTILE_SECRET
    const res = await post('/newsletter_subscribe', { email: 'someone@example.com', turnstile: 'x' })
    assert.equal(res.statusCode, 503)
    assert.deepEqual(res.json(), { error: 'unavailable' })
    assert.equal(res.headers['cache-control'], 'no-store')
  })

  it('confirm: 404 not_found for a malformed or missing token', async () => {
    for (const body of [{}, { token: 'short' }, { token: 'x'.repeat(43) + '!' }]) {
      const res = await post('/newsletter_confirm', body)
      assert.equal(res.statusCode, 404)
      assert.deepEqual(res.json(), { error: 'not_found' })
      assert.equal(res.headers['cache-control'], 'no-store')
    }
  })

  it('unsubscribe: an RFC 8058 one-click form post is not a 415, and always answers 200', async () => {
    const form = { 'content-type': 'application/x-www-form-urlencoded' }
    for (const [url, headers] of [
      ['/newsletter_unsubscribe?t=short', form],
      ['/newsletter_unsubscribe', form],
      ['/newsletter_unsubscribe?t=short', { 'content-type': 'application/x-www-form-urlencoded; charset=ISO-8859-1' }],
      ['/newsletter_unsubscribe', {}],
    ] as [string, Record<string, string>][]) {
      const res = await post(url, 'List-Unsubscribe=One-Click', headers)
      assert.equal(res.statusCode, 200, url)
      assert.deepEqual(res.json(), { ok: true })
      assert.equal(res.headers['cache-control'], 'no-store')
    }
    const json = await post('/newsletter_unsubscribe', { token: 'short' }, { 'content-type': 'application/json' })
    assert.equal(json.statusCode, 200)
  })

  it('account: 400 for a bad shape, 403 for a wrong key', async () => {
    const bad = await post('/newsletter_account', { email: 'a@example.com', action: 'status' })
    assert.equal(bad.statusCode, 400)
    const wrong = await post('/newsletter_account', {
      email: 'a@example.com',
      key: accountKey('b@example.com'),
      action: 'status',
    })
    assert.equal(wrong.statusCode, 403)
    assert.equal(wrong.headers['cache-control'], 'no-store')
    const action = await post('/newsletter_account', {
      email: 'a@example.com',
      key: accountKey('a@example.com'),
      action: 'delete',
    })
    assert.equal(action.statusCode, 400)
    // `verified` is read only for subscribe, and only an exact true skips the confirmation; the key is checked first
    const unverified = await post('/newsletter_account', {
      email: 'a@example.com',
      key: 'f'.repeat(64),
      action: 'subscribe',
      verified: false,
    })
    assert.equal(unverified.statusCode, 403)
  })

  it('ses_events: 400 non-JSON, 403 with no topic allowlist or the wrong topic, 429 past 60 a minute', async () => {
    const text = { 'content-type': 'text/plain; charset=UTF-8' }
    const signedLooking = JSON.stringify({
      Type: 'Notification',
      TopicArn: 'arn:aws:sns:eu-west-1:1:ours',
      Message: '{}',
    })
    const headers = { ...text, 'cf-connecting-ip': '198.51.100.30' }
    assert.equal((await post('/newsletter_ses_events', 'not json', headers)).statusCode, 400)

    delete process.env.NEWSLETTER_SNS_TOPIC_ARN
    const closed = await post('/newsletter_ses_events', signedLooking, headers)
    assert.equal(closed.statusCode, 403) // fails closed
    assert.equal(closed.headers['cache-control'], 'no-store')

    process.env.NEWSLETTER_SNS_TOPIC_ARN = 'arn:aws:sns:eu-west-1:1:other arn:aws:sns:eu-west-1:1:ours2'
    assert.equal((await post('/newsletter_ses_events', signedLooking, headers)).statusCode, 403)
    delete process.env.NEWSLETTER_SNS_TOPIC_ARN

    for (let i = 0; i < 70; i++) await post('/newsletter_ses_events', 'x', headers)
    assert.equal((await post('/newsletter_ses_events', 'x', headers)).statusCode, 429)
  })
})
