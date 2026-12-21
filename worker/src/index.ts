interface Env {
  URLS: KVNamespace
}

interface ShortenRequest {
  url: string
  thumbnail?: string
}

interface StoredURL {
  url: string
  thumbnail?: string
  created: number
}

const ALLOWED_ORIGINS = [
  'https://touchfractal.com',
  'https://www.touchfractal.com',
  'https://sweetandfizzy.com',
  'https://www.sweetandfizzy.com',
  'http://localhost:5173',
  'https://localhost:5173',
]

const BOT_UA_REGEX = /facebookexternalhit|WhatsApp|Twitterbot|Slackbot|Discordbot|Applebot|LinkedInBot|Googlebot|bingbot|preview/i

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'

function generateCode(length = 6): string {
  const bytes = new Uint8Array(length)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, b => BASE62[b % 62]).join('')
}

function corsHeaders(origin: string | null): Record<string, string> {
  const allowed = origin && ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0]
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  }
}

function ogHTML(code: string, workerUrl: string, originalUrl: string): string {
  const imageUrl = `${workerUrl}/${code}/image`
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta property="og:title" content="Touch Fractal">
  <meta property="og:description" content="Interactive fractal — tap to explore">
  <meta property="og:image" content="${imageUrl}">
  <meta property="og:image:width" content="512">
  <meta property="og:image:height" content="512">
  <meta property="og:url" content="${workerUrl}/${code}">
  <meta property="og:type" content="website">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="Touch Fractal">
  <meta name="twitter:description" content="Interactive fractal — tap to explore">
  <meta name="twitter:image" content="${imageUrl}">
  <meta http-equiv="refresh" content="0;url=${originalUrl}">
  <title>Touch Fractal</title>
</head>
<body>
  <p>Redirecting to <a href="${originalUrl}">Touch Fractal</a>...</p>
</body>
</html>`
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)
    const origin = request.headers.get('Origin')
    const workerUrl = `${url.protocol}//${url.host}`

    // CORS preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(origin) })
    }

    // POST /shorten
    if (request.method === 'POST' && url.pathname === '/shorten') {
      try {
        const body = await request.json() as ShortenRequest
        if (!body.url) {
          return new Response(JSON.stringify({ error: 'url is required' }), {
            status: 400,
            headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) },
          })
        }

        const code = generateCode()
        const stored: StoredURL = {
          url: body.url,
          thumbnail: body.thumbnail,
          created: Date.now(),
        }
        await env.URLS.put(code, JSON.stringify(stored))

        return new Response(JSON.stringify({ shortUrl: `${workerUrl}/${code}` }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) },
        })
      } catch {
        return new Response(JSON.stringify({ error: 'Invalid request' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) },
        })
      }
    }

    // GET /:code/image
    const imageMatch = url.pathname.match(/^\/([A-Za-z0-9]{6})\/image$/)
    if (request.method === 'GET' && imageMatch) {
      const code = imageMatch[1]
      const raw = await env.URLS.get(code)
      if (!raw) return new Response('Not found', { status: 404 })

      const stored = JSON.parse(raw) as StoredURL
      if (!stored.thumbnail) return new Response('No image', { status: 404 })

      // Parse data URL: data:image/png;base64,iVBOR...
      const match = stored.thumbnail.match(/^data:([^;]+);base64,(.+)$/)
      if (!match) return new Response('Invalid image data', { status: 500 })

      const contentType = match[1]
      const base64 = match[2]
      const binary = Uint8Array.from(atob(base64), c => c.charCodeAt(0))

      return new Response(binary, {
        status: 200,
        headers: {
          'Content-Type': contentType,
          'Cache-Control': 'public, max-age=31536000, immutable',
        },
      })
    }

    // GET /:code
    const codeMatch = url.pathname.match(/^\/([A-Za-z0-9]{6})$/)
    if (request.method === 'GET' && codeMatch) {
      const code = codeMatch[1]
      const raw = await env.URLS.get(code)
      if (!raw) return new Response('Not found', { status: 404 })

      const stored = JSON.parse(raw) as StoredURL
      const ua = request.headers.get('User-Agent') || ''

      // Serve OG HTML to bots for rich previews
      if (BOT_UA_REGEX.test(ua) && stored.thumbnail) {
        return new Response(ogHTML(code, workerUrl, stored.url), {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        })
      }

      // Redirect real browsers
      return Response.redirect(stored.url, 302)
    }

    return new Response('Not found', { status: 404 })
  },
} satisfies ExportedHandler<Env>
