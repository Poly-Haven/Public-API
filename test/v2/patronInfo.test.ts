import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { after, before, beforeEach, describe, it, mock } from 'node:test'
import { DocumentReference } from 'firebase-admin/firestore'
import type { FastifyInstance } from 'fastify'
import { getApp } from './fixtures.ts'

// PATCH /patron_info: the link a patron sets for themselves ends up on public asset pages.

const uuid = 'zz_test_patron'
let app: FastifyInstance
let saved: unknown[] = []

const patch = (fields: Record<string, unknown>) =>
  app.inject({
    method: 'PATCH',
    url: '/patron_info',
    payload: {
      uuid,
      key: crypto.createHmac('sha256', process.env.PATRON_INFO_KEY!).update(uuid).digest('hex'),
      ...fields,
    },
  })

before(async () => {
  app = await getApp()
  mock.method(DocumentReference.prototype, 'get', async () => ({ exists: true }))
  mock.method(DocumentReference.prototype, 'set', async (data: unknown) => saved.push(data))
})
beforeEach(() => {
  saved = []
})
after(() => mock.restoreAll())

describe('PATCH /patron_info url', () => {
  it('refuses anything but an http(s) address, and saves none of the request', async () => {
    for (const url of [
      'javascript:alert(1)',
      'JaVaScRiPt:alert(1)',
      ' javascript:alert(1)',
      'java\nscript:alert(1)',
      'javascript:alert(1)//https://example.com',
      'data:text/html,x',
      'example.com',
      '//example.com',
      ['javascript:alert(1)'],
      ['https://example.com'],
      { a: 1 },
      42,
      true,
    ]) {
      const res = await patch({ url, display_name: 'Test' })
      assert.equal(res.statusCode, 400, JSON.stringify(url))
    }
    assert.deepEqual(saved, [])
  })

  it('saves web addresses, and null or an empty string to clear the link', async () => {
    for (const url of ['https://example.com/me?a=1', 'http://example.com', 'HTTPS://example.com', null, '']) {
      const res = await patch({ url, display_name: 'Test' })
      assert.equal(res.statusCode, 200, JSON.stringify(url))
      assert.deepEqual(saved.pop(), { url, display_name: 'Test' })
    }
  })

  it('leaves requests without a link alone', async () => {
    assert.equal((await patch({ auto_sponsor: true })).statusCode, 200)
    assert.deepEqual(saved, [{ auto_sponsor: true }])
  })
})
