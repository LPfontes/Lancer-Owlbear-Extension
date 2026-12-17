import http from 'node:http'
import dns from 'node:dns/promises'
import net from 'node:net'
import { URL } from 'node:url'

const UPSTREAM_TIMEOUT_MS = 8000
const MAX_IMAGE_BYTES = 5 * 1024 * 1024 // 5 MB
const MAX_REDIRECTS = 3

const ALLOWED_IMAGE_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
  'image/avif',
])

/**
 * Resolves a COMP/CON ShareCode using COMP/CON v3 API Gateway (when COMPCON_API_KEY is configured)
 * and public fallback endpoints.
 * @param {string} rawCode
 * @returns {Promise<any>}
 */
export async function resolveShareCode(rawCode) {
  let shareCode = String(rawCode || '').trim()
  const linkMatch = shareCode.match(/\/link\/[^/]+\/([^/?#]+)/i)
  if (linkMatch?.[1]) {
    shareCode = linkMatch[1]
  }
  shareCode = shareCode.replace(/[^a-zA-Z0-9]/g, '').toUpperCase()

  if (!shareCode) {
    throw new Error('ShareCode ou URL do COMP/CON não informada.')
  }

  // 1. Consulta a API oficial do COMP/CON v3 se a chave estiver configurada via variável de ambiente
  const apiKey = process.env.COMPCON_API_KEY
  if (apiKey) {
    try {
      const apiUrl = `https://idu55qr85i.execute-api.us-east-1.amazonaws.com/prod/code?scope=item&codes=${encodeURIComponent(
        JSON.stringify([shareCode])
      )}`

      const codeResponse = await fetch(apiUrl, {
        method: 'GET',
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
        },
      })

      if (codeResponse.ok) {
        const resData = await codeResponse.json()
        const uri = resData?.uri || (Array.isArray(resData) && resData[0]?.uri)

        if (uri && typeof uri === 'string' && !uri.includes('..')) {
          const cfResponse = await fetch(`https://ds69h3g1zxwgy.cloudfront.net/${uri}`, {
            signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
          })

          if (cfResponse.ok) {
            const payload = await cfResponse.json()
            if (isValidCompconPayload(payload)) {
              return payload
            }
          }
        }
      }
    } catch (err) {
      console.warn(`[Proxy] Falha ao consultar API v3 para ${shareCode}:`, err?.message || err)
    }
  }

  // 2. URLs públicas de fallback
  const candidateUrls = [
    `https://compcon-app.firebaseio.com/shares/${shareCode}.json`,
    `https://cloud.compcon.app/api/share/${shareCode}`,
  ]

  for (const url of candidateUrls) {
    try {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
        headers: { Accept: 'application/json' },
      })

      if (response.ok) {
        const payload = await response.json()
        if (isValidCompconPayload(payload)) {
          return payload
        }
      }
    } catch {
      // Continua para o próximo fallback
    }
  }

  throw new Error(
    `Não foi possível localizar a ficha para o ShareCode "${shareCode}". Verifique o código ou importe o JSON exportado diretamente.`
  )
}

function isValidCompconPayload(payload) {
  return Boolean(
    payload &&
      typeof payload === 'object' &&
      (payload.callsign ||
        payload.pilot ||
        payload.mechs ||
        payload.itemType === 'pilot' ||
        String(payload.itemType || '').toLowerCase() === 'encounter' ||
        Array.isArray(payload.combatants) ||
        payload.sitrep ||
        payload.id ||
        payload.ID ||
        payload.name ||
        payload.npcClass ||
        payload.class ||
        payload.features)
  )
}

/**
 * Node HTTP Request Listener with CORS headers (used by Vite dev middleware and Vercel Functions).
 */
export async function handleProxyRequest(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
  res.setHeader('X-Content-Type-Options', 'nosniff')

  if (req.method === 'OPTIONS') {
    res.writeHead(204)
    res.end()
    return
  }

  if (req.method && req.method !== 'GET') {
    res.writeHead(405, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'Método não permitido.' }))
    return
  }

  const reqUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`)

  if (reqUrl.pathname.startsWith('/api/image')) {
    await handleImageProxy(reqUrl, res)
    return
  }

  if (reqUrl.pathname.startsWith('/api/share')) {
    const parts = reqUrl.pathname.split('/')
    let code = req.query?.code || parts[parts.length - 1]

    if (!code || code === 'share' || code === '[code]') {
      code = reqUrl.searchParams.get('code') || ''
    }

    if (!code) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'ShareCode é obrigatório.' }))
      return
    }

    try {
      const payload = await resolveShareCode(code)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(payload))
    } catch {
      res.writeHead(502, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Não foi possível resolver o ShareCode informado.' }))
    }
    return
  }

  res.writeHead(404, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ error: 'Rota não encontrada.' }))
}

/**
 * Proxy seguro de imagens (GET /api/image?url=...) para o Owlbear Rodeo.
 * - Valida protocolo, porta e TODOS os IPs resolvidos via DNS (anti-SSRF)
 * - Segue no máximo 3 redirects revalidando cada destino
 * - Permite apenas Content-Types de imagem raster (bloqueia HTML e SVG)
 * - Impõe timeout e teto de tamanho (5 MB)
 */
async function handleImageProxy(reqUrl, res) {
  const target = reqUrl.searchParams.get('url')

  if (!target) {
    res.writeHead(400, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'Falta o parâmetro "url".' }))
    return
  }

  let currentUrl
  try {
    currentUrl = await validatePublicImageUrl(target)
  } catch (err) {
    res.writeHead(400, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: err?.message || 'URL inválida ou não permitida.' }))
    return
  }

  try {
    let upstream = null
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      upstream = await fetch(currentUrl.href, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
        headers: { 'User-Agent': 'COMPCON-OBR-ImageProxy' },
      })

      if (upstream.status >= 300 && upstream.status < 400) {
        const location = upstream.headers.get('location')
        if (!location || hop === MAX_REDIRECTS) {
          res.writeHead(502, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'Redirecionamento inválido ou excessivo.' }))
          return
        }
        const nextTarget = new URL(location, currentUrl).href
        currentUrl = await validatePublicImageUrl(nextTarget)
        continue
      }

      break
    }

    if (!upstream || !upstream.ok) {
      res.writeHead(502, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Não foi possível carregar a imagem remota.' }))
      return
    }

    const rawContentType = (upstream.headers.get('content-type') || '').split(';')[0].trim().toLowerCase()
    if (!ALLOWED_IMAGE_MIME_TYPES.has(rawContentType)) {
      res.writeHead(415, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Tipo de mídia não permitido pelo proxy de imagens.' }))
      return
    }

    const declaredLen = Number(upstream.headers.get('content-length') || 0)
    if (declaredLen > MAX_IMAGE_BYTES) {
      res.writeHead(413, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Imagem excede o limite de 5 MB.' }))
      return
    }

    const buf = await readBodyWithLimit(upstream, MAX_IMAGE_BYTES)
    if (!buf) {
      res.writeHead(413, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Imagem excede o limite de 5 MB.' }))
      return
    }

    res.writeHead(200, {
      'Content-Type': rawContentType,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cache-Control': 'public, max-age=86400',
      'Content-Length': buf.length,
    })
    res.end(buf)
  } catch {
    res.writeHead(502, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'Erro ao obter imagem remota.' }))
  }
}

async function readBodyWithLimit(response, maxBytes) {
  if (!response.body) {
    const ab = await response.arrayBuffer()
    return ab.byteLength <= maxBytes ? Buffer.from(ab) : null
  }
  const reader = response.body.getReader()
  const chunks = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (value) {
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        return null
      }
      chunks.push(Buffer.from(value))
    }
  }
  return Buffer.concat(chunks, total)
}

/**
 * Valida URL e garante que todos os endereços DNS resolvidos são públicos (anti-SSRF).
 */
export async function validatePublicImageUrl(rawUrl) {
  let parsed
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error('Parâmetro "url" inválido.')
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Apenas URLs http(s) são permitidas.')
  }

  if (parsed.port && parsed.port !== '80' && parsed.port !== '443') {
    throw new Error('Porta não permitida.')
  }

  const normalizedHost = (parsed.hostname || '').toLowerCase().replace(/\.+$/, '')
  if (!normalizedHost || isBlockedHostname(normalizedHost)) {
    throw new Error('Host não permitido.')
  }

  if (net.isIP(normalizedHost)) {
    if (isPrivateIp(normalizedHost)) {
      throw new Error('Endereço IP privado não permitido.')
    }
    return parsed
  }

  let records
  try {
    records = await dns.lookup(normalizedHost, { all: true, verbatim: true })
  } catch {
    throw new Error('Não foi possível resolver o host informado.')
  }

  if (!Array.isArray(records) || records.length === 0) {
    throw new Error('Host sem endereço DNS válido.')
  }

  for (const record of records) {
    if (!record?.address || isPrivateIp(record.address)) {
      throw new Error('Host resolve para endereço privado não permitido.')
    }
  }

  return parsed
}

function isBlockedHostname(hostname) {
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) return true
  if (hostname === 'metadata.google.internal' || hostname.endsWith('.internal')) return true
  if (hostname.endsWith('.local')) return true
  return false
}

export function isPrivateIp(ip) {
  const clean = String(ip || '').toLowerCase().replace(/^\[|\]$/g, '')
  if (!clean) return true

  // IPv4 mapeado em IPv6 (ex.: ::ffff:127.0.0.1)
  if (clean.startsWith('::ffff:')) {
    return isPrivateIp(clean.slice(7))
  }

  const ipType = net.isIP(clean)
  if (ipType === 4) {
    const parts = clean.split('.').map(Number)
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true
    const [a, b] = parts
    if (a === 0 || a === 10 || a === 127) return true
    if (a === 169 && b === 254) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 100 && b >= 64 && b <= 127) return true // CGNAT
    if (a >= 224) return true // Multicast / reservado
    return false
  }

  if (ipType === 6) {
    if (clean === '::' || clean === '::1') return true
    if (clean.startsWith('fc') || clean.startsWith('fd')) return true // ULA fc00::/7
    if (/^fe[89ab]/.test(clean)) return true // Link-local fe80::/10
    if (clean.startsWith('ff')) return true // Multicast
    return false
  }

  return true
}

if (process.argv[1]?.includes('proxy.mjs')) {
  const PORT = process.env.PORT || 3001
  const server = http.createServer(handleProxyRequest)
  server.listen(PORT, () => {
    console.log(`[COMP/CON Proxy] Servidor rodando na porta ${PORT}`)
  })
}

export default handleProxyRequest
