import assert from 'node:assert/strict'
import { before, describe, it } from 'node:test'
import type { FastifyInstance } from 'fastify'
import { getApp } from './fixtures.ts'

// Malformed input to the v1 routes is a 4xx, never a 500: query values the query parser turns into arrays or
// objects, path params that cannot be Firestore document ids, and months that are not YYYY-MM.

let app: FastifyInstance

const status = async (url: string) => (await app.inject({ method: 'GET', url })).statusCode

before(async () => {
  app = await getApp()
})

describe('list parameters given as arrays or objects', () => {
  it('400s /assets?categories= and /categories?in= that are not a single string', async () => {
    for (const url of [
      '/assets?type=hdris&categories[$ne]=night',
      '/assets?type=hdris&categories=night&categories=clear',
      '/assets?t=hdris&c[]=night',
      '/categories/hdris?in[$ne]=night',
      '/categories/hdris?in=night&in=clear',
    ]) {
      assert.equal(await status(url), 400, url)
    }
  })

  it('still serves the comma-separated forms', async () => {
    assert.equal(await status('/assets?t=hdris&categories=night,outdoor'), 200)
    assert.equal(await status('/categories/hdris?in=night,outdoor'), 200)
  })
})

describe('path params that cannot be document ids', () => {
  // A bare `..` segment is resolved away by inject() before routing, so only encoded slashes are tried here.
  it('400s slashes, dot segments and reserved ids', async () => {
    for (const url of [
      '/gallery/render/%2F',
      '/gallery/render/abcdefghijklmnopqrst%2F..%2Fabcdefghijklmnopqrst',
      '/gallery/render/__x__',
      '/author/%2F',
      '/author/a%2F..%2Fb',
      '/author/__x__',
      '/text/a%2Fb',
      '/sponsor/__x__',
      '/sponsor/corp_..',
      '/info/__x__',
      '/files/__x__',
      '/renders/__x__',
      '/courses/__x__',
      '/timelines/__x__',
      '/v2/info/__x__',
      '/v2/files/__x__',
    ]) {
      assert.equal(await status(url), 400, url)
    }
  })
})

describe('/popularity months', () => {
  it('400s anything but YYYY-MM', async () => {
    for (const url of [
      '/popularity/tex/notadate',
      '/popularity/tex/2026-13',
      '/popularity/2026-13?share_amount=1',
      '/popularity/2026-00?share_amount=1',
      '/popularity/brown_planks_03?share_amount=1',
      '/popularity/2026-10-01?share_amount=1',
      '/popularity/..%2F2026-10?share_amount=1',
    ]) {
      assert.equal(await status(url), 400, url)
    }
  })

  it('answers an empty list for a month with nothing eligible', async () => {
    const hdris = await app.inject({ method: 'GET', url: '/popularity/2099-01?share_amount=0' })
    assert.equal(hdris.statusCode, 200)
    assert.deepEqual(hdris.json(), { hdris: [], author_totals: {} })
    const tex = await app.inject({ method: 'GET', url: '/popularity/tex/2099-01' })
    assert.equal(tex.statusCode, 200)
    assert.deepEqual(tex.json(), { textures: [], author_totals: {} })
  })
})
