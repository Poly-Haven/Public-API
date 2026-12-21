/**
 * Whether `id` can name a document directly inside a collection. A route that hands a path param to
 * `.doc()` must check this first: a slash addresses a different path (a subcollection's document, or no
 * document at all), and `.`, `..` and ids of the form `__name__` are reserved. Either way the SDK or the
 * server throws, which would otherwise be answered as a 500. Ids are also capped at 1500 bytes.
 */
export const isDocId = (id: unknown): id is string =>
  typeof id === 'string' &&
  id !== '' &&
  id !== '.' &&
  id !== '..' &&
  !id.includes('/') &&
  !/^__.*__$/.test(id) &&
  Buffer.byteLength(id) <= 1500
