import type { FastifyInstance } from 'fastify'

import type { NewsItem } from '../types/firestore.ts'

import cachedFirestore from '../utils/cachedFirestore.ts'

const cachedDb = cachedFirestore()

export default async function (fastify: FastifyInstance) {
  fastify.get('/', async (req, reply) => {
    const now = new Date().toISOString()
    const collection = await cachedDb.collection('news').get()
    let docs: NewsItem[] = []
    collection.forEach((doc) => {
      const data = doc.data() as NewsItem
      if (data.active && data.date_start <= now && data.date_end >= now) {
        data.key = doc.id
        docs.push(data)
      }
    })
    // Cards start and end by the clock, and a live-stream card must drop off soon after the stream, so keep this short.
    // The zone's page rule would floor it at 12h; the Cache Rule "news respects origin" lets it through. Admin purges
    // on every card write, so this only bounds how late a time-based start or end shows.
    reply.header('Cache-Control', 'public, max-age=60, s-maxage=300')
    return reply.code(200).send(docs)
  })

  // News/announcements for the Blender add-on.
  fastify.get('/blender', async (req, reply) => {
    const now = new Date().toISOString()
    const collection = await cachedDb.collection('news_blender').get()
    let docs: NewsItem[] = []
    collection.forEach((doc) => {
      const data = doc.data() as NewsItem
      if (data.active && data.date_start <= now && data.date_end >= now) {
        data.key = doc.id
        docs.push(data)
      }
    })
    reply.header('Cache-Control', 'public, max-age=3600') // 1h edge cache
    return reply.code(200).send(docs)
  })
}
