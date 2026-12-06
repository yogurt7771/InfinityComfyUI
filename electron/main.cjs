const { app, BrowserWindow, ipcMain, Menu, shell, Tray } = require('electron')
const http = require('node:http')
const net = require('node:net')
const fs = require('node:fs/promises')
const path = require('node:path')
const tls = require('node:tls')
const {
  loadProjectAsset,
  loadProjectLibrary,
  missingProjectAssets,
  saveProjectAsset,
  saveProjectLibrary,
} = require('./projectAssetStorage.cjs')

const PROJECTS_FOLDER = 'projects'
const COMFY_PROXY_SEGMENT = '__comfy_proxy'
const COMFY_PROXY_PREFIX = `/${COMFY_PROXY_SEGMENT}/`
const COMFY_PROXY_TOKEN_PARAM = '__infinity_comfy_token'
const LOCAL_APP_PORT = Math.max(1, Number(process.env.INFINITY_LOCAL_PORT) || 7930)
const LOCAL_APP_HEALTH_PATH = '/__infinity_health'
const browserLauncherMode = process.env.INFINITY_APP_MODE === 'launcher'
const hasSingleInstanceLock = !browserLauncherMode || app.requestSingleInstanceLock()
let localAppServer
let localAppServerUrl
let launcherTray
let mainWindow

const portableExecutableDirectory = () => {
  const directory = process.env.PORTABLE_EXECUTABLE_DIR
  return typeof directory === 'string' && directory.trim() ? directory : undefined
}

const appDirectory = () =>
  app.isPackaged ? portableExecutableDirectory() ?? path.dirname(app.getPath('exe')) : path.join(__dirname, '..')

const rendererDevelopmentUrl = () => {
  const value = process.env.INFINITY_DEV_SERVER_URL?.trim()
  if (!value || app.isPackaged) return undefined
  const parsed = new URL(value)
  if (parsed.protocol !== 'http:' || !['127.0.0.1', 'localhost', '::1'].includes(parsed.hostname)) {
    throw new Error('INFINITY_DEV_SERVER_URL must be a loopback HTTP URL')
  }
  return parsed.toString()
}

const writableDirectory = async (directory) => {
  await fs.mkdir(directory, { recursive: true })
  const probe = path.join(directory, `.write-test-${process.pid}`)
  await fs.writeFile(probe, 'ok')
  await fs.unlink(probe)
  return directory
}

const projectsRoot = async () => {
  const besideExecutable = path.join(appDirectory(), PROJECTS_FOLDER)
  try {
    return await writableDirectory(besideExecutable)
  } catch {
    return writableDirectory(path.join(app.getPath('userData'), PROJECTS_FOLDER))
  }
}

const appIconPath = () =>
  app.isPackaged ? path.join(process.resourcesPath, 'icon.ico') : path.join(__dirname, '..', 'build', 'icon.ico')

const normalizedComfyBaseUrl = (baseUrl) => {
  const parsed = new URL(baseUrl)
  parsed.hash = ''
  parsed.search = ''
  return parsed.toString().replace(/\/+$/, '')
}

const blockedProxyHeaders = new Set([
  'connection',
  'content-encoding',
  'content-length',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

const readRequestBody = (request) =>
  new Promise((resolve, reject) => {
    const chunks = []
    request.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    request.on('end', () => resolve(Buffer.concat(chunks)))
    request.on('error', reject)
  })

const comfyProxyTokenFromFileContent = (content) => {
  const token = content.split(/\r?\n/, 1)[0]?.trim()
  return token || undefined
}

const configuredProxyBearerToken = async () => {
  const envToken = process.env.COMFY_PROXY_BEARER_TOKEN?.trim()
  if (envToken) return envToken

  const tokenFile = process.env.COMFY_PROXY_TOKEN_FILE?.trim()
  if (!tokenFile) return undefined

  try {
    return comfyProxyTokenFromFileContent(await fs.readFile(tokenFile, 'utf8'))
  } catch {
    return undefined
  }
}

const proxyRequestHeaders = async (request, bearerToken) => {
  const headers = new Headers()
  for (const [key, value] of Object.entries(request.headers)) {
    if (blockedProxyHeaders.has(key.toLowerCase())) continue
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item)
    } else if (value !== undefined) {
      headers.set(key, value)
    }
  }
  if (bearerToken && !headers.has('Authorization')) headers.set('Authorization', `Bearer ${bearerToken}`)
  return headers
}

const shouldAttachProxyBearer = (request, targetUrl) => {
  const accept = String(request.headers.accept || '').toLowerCase()
  if (accept.includes('text/html')) return false
  const pathname = targetUrl.pathname.toLowerCase()
  const staticFileExtension = /\.[a-z0-9]{1,8}$/.test(pathname)
  return !staticFileExtension || pathname.endsWith('.json')
}

const proxyCookiePath = (proxyBase) => (proxyBase.endsWith('/') ? proxyBase : `${proxyBase}/`)

const rewriteComfyProxySetCookie = (value, proxyBase) => {
  const parts = value.split(';')
  let hasPath = false
  const rewritten = []
  for (const part of parts) {
    const trimmed = part.trim()
    const key = trimmed.split('=', 1)[0]?.toLowerCase()
    if (key === 'domain') continue
    if (key === 'path') {
      if (!hasPath) rewritten.push(` Path=${proxyCookiePath(proxyBase)}`)
      hasPath = true
      continue
    }
    rewritten.push(part)
  }
  if (!hasPath) rewritten.push(` Path=${proxyCookiePath(proxyBase)}`)
  return rewritten.join(';')
}

const comfyProxyRequestParts = (rawUrl) => {
  const requestUrl = new URL(rawUrl || '/', 'http://127.0.0.1')
  if (!requestUrl.pathname.startsWith(COMFY_PROXY_PREFIX)) return undefined

  const pathAfterPrefix = requestUrl.pathname.slice(COMFY_PROXY_PREFIX.length)
  const slashIndex = pathAfterPrefix.indexOf('/')
  const encodedBaseUrl = slashIndex === -1 ? pathAfterPrefix : pathAfterPrefix.slice(0, slashIndex)
  const targetPath = slashIndex === -1 ? '/' : pathAfterPrefix.slice(slashIndex) || '/'
  const targetBase = normalizedComfyBaseUrl(decodeURIComponent(encodedBaseUrl))
  return {
    requestUrl,
    encodedBaseUrl,
    targetBase,
    targetPath,
    proxyBase: `${COMFY_PROXY_PREFIX}${encodedBaseUrl}/`,
  }
}

const websocketOriginFor = (targetUrl) => `${targetUrl.protocol === 'wss:' ? 'https:' : 'http:'}//${targetUrl.host}`

const blockedWebSocketProxyHeaders = new Set([
  'connection',
  'content-length',
  'host',
  'proxy-authenticate',
  'proxy-authorization',
  'sec-websocket-accept',
  'upgrade',
])

const websocketProxyHeaders = (request, targetUrl, bearerToken) => {
  const headers = []
  const seen = new Set()
  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    const key = request.rawHeaders[index]
    const value = request.rawHeaders[index + 1]
    const lower = key.toLowerCase()
    if (blockedWebSocketProxyHeaders.has(lower)) continue
    headers.push(lower === 'origin' ? `${key}: ${websocketOriginFor(targetUrl)}` : `${key}: ${value}`)
    seen.add(lower)
  }

  headers.unshift(`Host: ${targetUrl.host}`, 'Connection: Upgrade', 'Upgrade: websocket')
  if (!seen.has('origin')) headers.push(`Origin: ${websocketOriginFor(targetUrl)}`)
  if (bearerToken && !seen.has('authorization')) headers.push(`Authorization: Bearer ${bearerToken}`)
  return headers
}

const comfyProxyServiceWorkerScript = () => `const proxyPrefix = ${JSON.stringify(COMFY_PROXY_PREFIX)};
const proxyTokenParam = ${JSON.stringify(COMFY_PROXY_TOKEN_PARAM)};
const proxyToken = new URL(self.location.href).searchParams.get(proxyTokenParam) || '';
const encodedBasePattern = /^https?(:|%3A)/i;
const selfScriptPath = proxyPrefix + '__infinity_sw.js';
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname === selfScriptPath) return;
  if (url.pathname.startsWith(proxyPrefix) && encodedBasePattern.test(url.pathname.slice(proxyPrefix.length))) return;
  event.respondWith((async () => {
    const client = event.clientId ? await self.clients.get(event.clientId) : undefined;
    const clientPathname = client?.url ? new URL(client.url).pathname : '';
    const referrer = event.request.referrer ? new URL(event.request.referrer).pathname : '';
    const ownerPathname = encodedBasePattern.test(clientPathname.slice(proxyPrefix.length)) && clientPathname.startsWith(proxyPrefix)
      ? clientPathname
      : referrer.startsWith(proxyPrefix) && encodedBasePattern.test(referrer.slice(proxyPrefix.length))
        ? referrer
        : '';
    let target = url;
    if (ownerPathname) {
      const ownerRest = ownerPathname.slice(proxyPrefix.length);
      const slashIndex = ownerRest.indexOf('/');
      const ownerBase = proxyPrefix + (slashIndex === -1 ? ownerRest + '/' : ownerRest.slice(0, slashIndex + 1));
      const relativePath = url.pathname.startsWith(proxyPrefix)
        ? url.pathname.slice(proxyPrefix.length)
        : url.pathname.replace(/^\\/+/, '');
      target = new URL(ownerBase + relativePath + url.search, self.location.origin);
    }
    if (proxyToken && !target.searchParams.has(proxyTokenParam)) target.searchParams.set(proxyTokenParam, proxyToken);
    return fetch(new Request(target.toString(), event.request));
  })());
});
`

const comfyProxyBridge = (proxyBase, targetBase, bearerToken) => `<script>
(() => {
  const proxyBase = ${JSON.stringify(proxyBase)};
  const targetBase = ${JSON.stringify(targetBase)};
  const proxyTokenParam = ${JSON.stringify(COMFY_PROXY_TOKEN_PARAM)};
  const proxyBearerToken = ${JSON.stringify(bearerToken ?? '')};
  const proxyAuthParams = new URLSearchParams(location.search);
  if (proxyBearerToken && !proxyAuthParams.has(proxyTokenParam)) proxyAuthParams.set(proxyTokenParam, proxyBearerToken);
  let infinityLoginSubmitted = false;
  let infinityLoginReadyTimer;
  const infinityLoginSource = () => window.parent !== window ? window.parent : window.opener;
  const infinityLoginRejected = new URL(location.href).searchParams.has('wrong_password');
  const infinityLoginForm = () => {
    const form = document.querySelector('form#form_login, form[action$="/login"]');
    const passwordInput = form?.querySelector('input[type="password"][name="password"], input#password');
    return form instanceof HTMLFormElement && passwordInput instanceof HTMLInputElement
      ? { form, passwordInput }
      : undefined;
  };
  const announceInfinityLoginReady = () => {
    if (infinityLoginSubmitted || infinityLoginRejected || !infinityLoginForm()) return;
    infinityLoginSource()?.postMessage({ type: 'infinity-comfy-login-ready' }, location.origin);
  };
  if (/\\/login\\/?$/.test(location.pathname) && !infinityLoginRejected) {
    infinityLoginReadyTimer = window.setInterval(announceInfinityLoginReady, 250);
    window.setTimeout(() => window.clearInterval(infinityLoginReadyTimer), 60000);
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', announceInfinityLoginReady, { once: true });
    } else {
      announceInfinityLoginReady();
    }
  }
  const submitInfinityLogin = (password) => {
    if (infinityLoginSubmitted || typeof password !== 'string' || !password) return false;
    const login = infinityLoginForm();
    if (!login) return false;
    const { form, passwordInput } = login;
    const usernameInput = form.querySelector('input[name="username"]');
    window.clearInterval(infinityLoginReadyTimer);
    passwordInput.value = password;
    passwordInput.dispatchEvent(new Event('input', { bubbles: true }));
    passwordInput.dispatchEvent(new Event('change', { bubbles: true }));
    infinityLoginSource()?.postMessage({ type: 'infinity-comfy-login-handled' }, location.origin);
    if (usernameInput instanceof HTMLInputElement && usernameInput.required && !usernameInput.value) {
      usernameInput.focus();
      return false;
    }
    infinityLoginSubmitted = true;
    form.requestSubmit();
    return true;
  };
  window.addEventListener('message', (event) => {
    if (event.source !== window.parent && event.source !== window.opener) return;
    if (event.origin !== location.origin) return;
    if (event.data?.type !== 'infinity-comfy-login') return;
    submitInfinityLogin(event.data.password);
  });
  let infinityAppReadyAnnounced = false;
  const infinityAppReadyTimer = window.setInterval(() => {
    if (infinityAppReadyAnnounced) return;
    if (!window.app?.vueAppReady || !window.app?.graph) return;
    infinityAppReadyAnnounced = true;
    window.clearInterval(infinityAppReadyTimer);
    window.setTimeout(() => {
      infinityLoginSource()?.postMessage({ type: 'infinity-comfy-app-ready' }, location.origin);
    }, 500);
  }, 250);
  window.setTimeout(() => window.clearInterval(infinityAppReadyTimer), 120000);
  if ('serviceWorker' in navigator) {
    const infinitySwToken = proxyAuthParams.get(proxyTokenParam) || '';
    const infinitySwPath = ${JSON.stringify(COMFY_PROXY_PREFIX)} + '__infinity_sw.js';
    const infinitySwUrl =
      infinitySwPath + (infinitySwToken ? '?' + proxyTokenParam + '=' + encodeURIComponent(infinitySwToken) : '');
    navigator.serviceWorker.register(infinitySwUrl, { scope: ${JSON.stringify(COMFY_PROXY_PREFIX)} }).catch(() => {});
    if (!navigator.serviceWorker.controller) {
      const infinitySwReloadKey = 'infinity-comfy-sw:' + proxyBase;
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (sessionStorage.getItem(infinitySwReloadKey)) return;
        sessionStorage.setItem(infinitySwReloadKey, '1');
        location.reload();
      });
    }
  }
  const withProxyAuth = (value) => {
    try {
      const parsed = new URL(value, location.href);
      if (parsed.origin !== location.origin || !parsed.pathname.startsWith(proxyBase)) return value;
      for (const [key, authValue] of proxyAuthParams) {
        if (!parsed.searchParams.has(key)) parsed.searchParams.set(key, authValue);
      }
      return parsed.pathname + parsed.search + parsed.hash;
    } catch {
      return value;
    }
  };
  const proxiedPath = (pathname, search = '', hash = '') =>
    withProxyAuth(proxyBase + String(pathname || '/').replace(/^\\/+/, '') + search + hash);
  const proxiedWebSocketUrl = (pathname, search = '', hash = '') => {
    const routed = new URL(proxiedPath(pathname, search, hash), location.href);
    routed.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    return routed.toString();
  };
  const route = (value) => {
    const raw = String(value);
    if (raw.startsWith('data:') || raw.startsWith('blob:')) return raw;
    if (raw.startsWith(proxyBase)) return withProxyAuth(raw);
    if (raw.startsWith('/')) return withProxyAuth(proxyBase + raw.slice(1));
    try {
      const parsed = new URL(raw, location.href);
      const target = new URL(targetBase);
      if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.origin === target.origin) {
        return proxiedPath(parsed.pathname, parsed.search, parsed.hash);
      }
      if (parsed.origin === location.origin && parsed.pathname.startsWith(proxyBase)) {
        return withProxyAuth(parsed.pathname + parsed.search + parsed.hash);
      }
      if (parsed.origin === location.origin && !parsed.pathname.startsWith(proxyBase)) {
        return proxiedPath(parsed.pathname, parsed.search, parsed.hash);
      }
    } catch {}
    return raw;
  };
  const routeWebSocket = (value) => {
    const raw = String(value);
    try {
      const parsed = new URL(raw, location.href);
      const target = new URL(targetBase);
      if (parsed.host === location.host && parsed.pathname.startsWith(proxyBase)) {
        const routed = new URL(withProxyAuth(parsed.pathname + parsed.search + parsed.hash), location.href);
        routed.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
        return routed.toString();
      }
      if (parsed.origin === location.origin && parsed.pathname.startsWith(proxyBase)) {
        const routed = new URL(withProxyAuth(parsed.pathname + parsed.search + parsed.hash), location.href);
        routed.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
        return routed.toString();
      }
      if ((parsed.protocol === 'ws:' || parsed.protocol === 'wss:') && parsed.host === target.host) {
        return proxiedWebSocketUrl(parsed.pathname, parsed.search, parsed.hash);
      }
      if ((parsed.protocol === 'ws:' || parsed.protocol === 'wss:') && parsed.host === location.host) {
        return proxiedWebSocketUrl(parsed.pathname, parsed.search, parsed.hash);
      }
      if (parsed.origin === location.origin && !parsed.pathname.startsWith(proxyBase)) {
        return proxiedWebSocketUrl(parsed.pathname, parsed.search, parsed.hash);
      }
    } catch {}
    return raw;
  };
  const nativeFetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    if (typeof input === 'string' || input instanceof URL) return nativeFetch(route(input), init);
    if (input instanceof Request) {
      const next = route(input.url);
      return nativeFetch(next === input.url ? input : new Request(next, input), init);
    }
    return nativeFetch(input, init);
  };
  const NativeXHR = window.XMLHttpRequest;
  window.XMLHttpRequest = function XMLHttpRequest() {
    const xhr = new NativeXHR();
    const open = xhr.open;
    xhr.open = function(method, url, ...rest) {
      return open.call(xhr, method, route(url), ...rest);
    };
    return xhr;
  };
  const NativeWebSocket = window.WebSocket;
  window.WebSocket = function WebSocket(url, protocols) {
    const next = routeWebSocket(url);
    return protocols === undefined ? new NativeWebSocket(next) : new NativeWebSocket(next, protocols);
  };
  window.WebSocket.prototype = NativeWebSocket.prototype;
  if (window.EventSource) {
    const NativeEventSource = window.EventSource;
    window.EventSource = function EventSource(url, init) {
      return new NativeEventSource(route(url), init);
    };
    window.EventSource.prototype = NativeEventSource.prototype;
  }
  if (navigator.sendBeacon) {
    const nativeSendBeacon = navigator.sendBeacon.bind(navigator);
    navigator.sendBeacon = (url, data) => nativeSendBeacon(route(url), data);
  }
  if (window.Worker) {
    const NativeWorker = window.Worker;
    window.Worker = function Worker(url, options) {
      return new NativeWorker(route(url), options);
    };
    window.Worker.prototype = NativeWorker.prototype;
  }
  if (window.SharedWorker) {
    const NativeSharedWorker = window.SharedWorker;
    window.SharedWorker = function SharedWorker(url, options) {
      return new NativeSharedWorker(route(url), options);
    };
    window.SharedWorker.prototype = NativeSharedWorker.prototype;
  }
  document.addEventListener('submit', (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement)) return;
    const action = form.getAttribute('action');
    if (!action) return;
    const routed = route(action);
    if (routed !== action) form.action = new URL(routed, location.href).toString();
  }, true);
  document.addEventListener('click', (event) => {
    const anchor = event.target?.closest?.('a[href]');
    if (!anchor || anchor.target || anchor.download || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const href = anchor.getAttribute('href');
    if (!href) return;
    const routed = route(href);
    if (routed === href) return;
    event.preventDefault();
    location.href = routed;
  }, true);
})();
</script>`

const injectComfyProxyBridge = (html, proxyBase, targetBase, bearerToken) => {
  const bridge = comfyProxyBridge(proxyBase, targetBase, bearerToken)
  return html.includes('</head>') ? html.replace('</head>', `${bridge}</head>`) : `${bridge}${html}`
}

const rewriteComfyProxyLocation = (value, proxyBase, targetBase, bearerToken) => {
  try {
    const targetOrigin = new URL(targetBase).origin
    const parsed = new URL(value, `${targetBase}/`)
    if (parsed.origin !== targetOrigin) return value
    if (bearerToken && !parsed.searchParams.has(COMFY_PROXY_TOKEN_PARAM)) {
      parsed.searchParams.set(COMFY_PROXY_TOKEN_PARAM, bearerToken)
    }
    return `${proxyBase}${parsed.pathname.replace(/^\/+/, '')}${parsed.search}${parsed.hash}`
  } catch {
    return value
  }
}

const rewriteComfyProxyResponseHeader = (key, value, proxyBase, targetBase, bearerToken) => {
  if (key.toLowerCase() === 'location') return rewriteComfyProxyLocation(value, proxyBase, targetBase, bearerToken)
  if (key.toLowerCase() === 'set-cookie') return rewriteComfyProxySetCookie(value, proxyBase)
  return value
}

const setComfyProxyResponseHeaders = (response, headers, proxyBase, targetBase, bearerToken) => {
  const setCookies =
    typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : headers.get('set-cookie') ? [headers.get('set-cookie')] : []
  headers.forEach((value, key) => {
    const lower = key.toLowerCase()
    if (lower === 'set-cookie' || blockedProxyHeaders.has(lower)) return
    response.setHeader(key, rewriteComfyProxyResponseHeader(key, value, proxyBase, targetBase, bearerToken))
  })
  if (setCookies.length > 0) {
    response.setHeader(
      'set-cookie',
      setCookies.filter(Boolean).map((value) => rewriteComfyProxySetCookie(value, proxyBase)),
    )
  }
}

const serveComfyProxy = async (request, response, requestUrl) => {
  if (requestUrl.pathname === `${COMFY_PROXY_PREFIX}__infinity_sw.js`) {
    response.statusCode = 200
    response.setHeader('content-type', 'text/javascript; charset=utf-8')
    response.setHeader('cache-control', 'no-store')
    response.end(comfyProxyServiceWorkerScript())
    return
  }
  const parts = comfyProxyRequestParts(requestUrl.pathname + requestUrl.search)
  if (!parts) {
    response.statusCode = 404
    response.end('Not found')
    return
  }
  const { targetPath, targetBase, proxyBase } = parts
  if (targetPath === '/__infinity_sw.js') {
    // 兼容旧路径（scope 含转义字符无法注册，仅为向后兼容保留输出）。
    response.statusCode = 200
    response.setHeader('content-type', 'text/javascript; charset=utf-8')
    response.setHeader('cache-control', 'no-store')
    response.end(comfyProxyServiceWorkerScript())
    return
  }
  const targetUrl = new URL(targetPath, `${targetBase}/`)
  targetUrl.search = requestUrl.search
  targetUrl.searchParams.delete(COMFY_PROXY_TOKEN_PARAM)
  const bearerToken = requestUrl.searchParams.get(COMFY_PROXY_TOKEN_PARAM)?.trim() || (await configuredProxyBearerToken())
  const hasBody = request.method !== 'GET' && request.method !== 'HEAD'
  const proxied = await fetch(targetUrl, {
    method: request.method,
    headers: await proxyRequestHeaders(request, shouldAttachProxyBearer(request, targetUrl) ? bearerToken : undefined),
    body: hasBody ? await readRequestBody(request) : undefined,
    redirect: 'manual',
  })
  const contentType = proxied.headers.get('content-type') ?? ''

  response.statusCode = proxied.status
  setComfyProxyResponseHeaders(response, proxied.headers, proxyBase, targetBase, bearerToken)
  response.setHeader('Access-Control-Allow-Origin', '*')

  if (contentType.includes('text/html')) {
    response.setHeader('content-type', 'text/html; charset=utf-8')
    response.end(injectComfyProxyBridge(await proxied.text(), proxyBase, targetBase, bearerToken))
    return
  }

  response.end(Buffer.from(await proxied.arrayBuffer()))
}

const mimeTypeFor = (filePath) => {
  const extension = path.extname(filePath).toLowerCase()
  if (extension === '.html') return 'text/html; charset=utf-8'
  if (extension === '.js' || extension === '.mjs') return 'text/javascript; charset=utf-8'
  if (extension === '.css') return 'text/css; charset=utf-8'
  if (extension === '.json') return 'application/json; charset=utf-8'
  if (extension === '.svg') return 'image/svg+xml'
  if (extension === '.png') return 'image/png'
  if (extension === '.ico') return 'image/x-icon'
  if (extension === '.webp') return 'image/webp'
  if (extension === '.woff2') return 'font/woff2'
  return 'application/octet-stream'
}

const serveStaticApp = async (response, requestPath) => {
  const distDir = path.join(__dirname, '..', 'app-dist')
  const decodedPath = decodeURIComponent(requestPath)
  const relativePath = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '')
  const candidatePath = path.normalize(path.join(distDir, relativePath))
  const safePath = candidatePath.startsWith(distDir) ? candidatePath : path.join(distDir, 'index.html')

  try {
    const content = await fs.readFile(safePath)
    response.setHeader('content-type', mimeTypeFor(safePath))
    response.end(content)
  } catch {
    const html = await fs.readFile(path.join(distDir, 'index.html'))
    response.setHeader('content-type', 'text/html; charset=utf-8')
    response.end(html)
  }
}

const startAppServer = () =>
  new Promise((resolve, reject) => {
    if (localAppServerUrl) {
      resolve(localAppServerUrl)
      return
    }
    localAppServer = http.createServer((request, response) => {
      void (async () => {
        try {
          const requestUrl = new URL(request.url || '/', 'http://127.0.0.1')
          if (requestUrl.pathname === LOCAL_APP_HEALTH_PATH) {
            response.setHeader('content-type', 'application/json; charset=utf-8')
            response.end(JSON.stringify({ application: 'Infinity ComfyUI', proxy: 'v5.17.1' }))
            return
          }
          if (requestUrl.pathname.startsWith(COMFY_PROXY_PREFIX)) {
            await serveComfyProxy(request, response, requestUrl)
            return
          }
          await serveStaticApp(response, requestUrl.pathname)
        } catch (err) {
          response.statusCode = 502
          response.setHeader('content-type', 'text/plain; charset=utf-8')
          response.end(err instanceof Error ? err.message : 'Infinity app server failed')
        }
      })()
    })
    localAppServer.on('upgrade', (request, socket, head) => {
      void (async () => {
        const fail = () => {
          if (!socket.destroyed) {
            socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n')
            socket.destroy()
          }
        }

        try {
          const parts = comfyProxyRequestParts(request.url)
          if (!parts) {
            socket.destroy()
            return
          }
          const { requestUrl, targetPath, targetBase } = parts
          const targetUrl = new URL(targetPath, `${targetBase}/`)
          targetUrl.protocol = targetUrl.protocol === 'https:' ? 'wss:' : 'ws:'
          targetUrl.search = requestUrl.search
          targetUrl.searchParams.delete(COMFY_PROXY_TOKEN_PARAM)
          const bearerToken = requestUrl.searchParams.get(COMFY_PROXY_TOKEN_PARAM)?.trim() || (await configuredProxyBearerToken())
          const port = Number(targetUrl.port || (targetUrl.protocol === 'wss:' ? 443 : 80))
          const connectOptions = { host: targetUrl.hostname, port, servername: targetUrl.hostname }
          const upstream =
            targetUrl.protocol === 'wss:' ? tls.connect(connectOptions, onConnect) : net.connect(connectOptions, onConnect)

          function onConnect() {
            upstream.write(
              `GET ${targetUrl.pathname}${targetUrl.search} HTTP/1.1\r\n${websocketProxyHeaders(
                request,
                targetUrl,
                bearerToken,
              ).join('\r\n')}\r\n\r\n`,
            )
            if (head.length > 0) upstream.write(head)
            upstream.pipe(socket)
            socket.pipe(upstream)
          }

          upstream.on('error', fail)
          socket.on('error', () => upstream.destroy())
        } catch {
          fail()
        }
      })()
    })
    let retriedWithAvailablePort = false
    const handleServerError = (error) => {
      if (
        !retriedWithAvailablePort &&
        error &&
        typeof error === 'object' &&
        error.code === 'EADDRINUSE'
      ) {
        retriedWithAvailablePort = true
        localAppServer.listen(0, '127.0.0.1')
        return
      }
      reject(error)
    }
    localAppServer.on('error', handleServerError)
    localAppServer.on('listening', () => {
      const address = localAppServer.address()
      if (!address || typeof address === 'string') {
        reject(new Error('Unable to start local app server'))
        return
      }
      localAppServerUrl = `http://127.0.0.1:${address.port}/`
      resolve(localAppServerUrl)
    })
    localAppServer.listen(LOCAL_APP_PORT, '127.0.0.1')
  })

// Media travel one asset per message: a library message holding every copy of every medium can be too large for IPC.
ipcMain.handle('infinity-storage:load', async () => loadProjectLibrary(await projectsRoot(), { hydrate: false }))
ipcMain.handle('infinity-storage:load-asset', async (_event, projectRef, assetId) =>
  loadProjectAsset(await projectsRoot(), projectRef, assetId),
)
ipcMain.handle('infinity-storage:missing-assets', async (_event, projectRef, assetIds) =>
  missingProjectAssets(await projectsRoot(), projectRef, assetIds),
)
ipcMain.handle('infinity-storage:save-asset', async (_event, projectRef, asset) =>
  saveProjectAsset(await projectsRoot(), projectRef, asset),
)
ipcMain.handle('infinity-storage:save', async (_event, payload) => saveProjectLibrary(await projectsRoot(), payload))

async function createWindow() {
  const appUrl = rendererDevelopmentUrl() ?? (await startAppServer())
  const appOrigin = new URL(appUrl).origin
  const win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1100,
    minHeight: 720,
    title: 'Infinity ComfyUI',
    icon: appIconPath(),
    backgroundColor: '#eef2f3',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, 'preload.cjs'),
      sandbox: true,
    },
  })

  mainWindow = win
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = undefined
  })

  win.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url)
      if (parsed.origin === appOrigin && parsed.pathname.startsWith(COMFY_PROXY_PREFIX)) {
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            width: 1280,
            height: 860,
            minWidth: 900,
            minHeight: 640,
            backgroundColor: '#151719',
            webPreferences: {
              contextIsolation: true,
              nodeIntegration: false,
              sandbox: true,
            },
          },
        }
      }
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') void shell.openExternal(parsed.toString())
    } catch {
      // Invalid and non-web popup targets stay blocked inside the desktop app.
    }
    return { action: 'deny' }
  })

  await win.loadURL(appUrl)
}

const openLauncherPage = async () => {
  const appUrl = rendererDevelopmentUrl() ?? (await startAppServer())
  await shell.openExternal(appUrl)
}

const createLauncher = async () => {
  const appUrl = rendererDevelopmentUrl() ?? (await startAppServer())
  launcherTray = new Tray(appIconPath())
  launcherTray.setToolTip('Infinity ComfyUI Launcher')
  launcherTray.setContextMenu(
    Menu.buildFromTemplate([
      {
        label: 'Open Infinity ComfyUI',
        click: () => void shell.openExternal(appUrl),
      },
      { type: 'separator' },
      {
        label: 'Quit',
        click: () => app.quit(),
      },
    ]),
  )
  launcherTray.on('double-click', () => void shell.openExternal(appUrl))
  await shell.openExternal(appUrl)
}

if (!hasSingleInstanceLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (browserLauncherMode) void openLauncherPage()
  })

  app.whenReady().then(() => {
    const launch = browserLauncherMode ? createLauncher() : createWindow()
    void launch.catch((error) => {
      console.error(error)
      app.quit()
    })

    app.on('activate', () => {
      if (browserLauncherMode) {
        void openLauncherPage()
      } else if (BrowserWindow.getAllWindows().length === 0) {
        void createWindow()
      }
    })
  })
}

app.on('window-all-closed', () => {
  if (!browserLauncherMode && process.platform !== 'darwin') app.quit()
})

app.on('before-quit', () => {
  launcherTray?.destroy()
  launcherTray = undefined
  if (!localAppServer) return
  localAppServer.close()
  localAppServer = undefined
  localAppServerUrl = undefined
})
