const fs = require('node:fs/promises')
const path = require('node:path')

const CONFIG_FOLDER = 'config'
const ASSETS_FOLDER = 'assets'

const safeSegment = (value, fallback) => {
  const cleaned = String(value ?? '')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '')
    .slice(0, 96)

  return cleaned || fallback
}

const writeFileAtomic = async (filePath, data) => {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  const tempPath = `${filePath}.tmp`
  await fs.writeFile(tempPath, data)
  await fs.rename(tempPath, filePath)
}

const writeJsonText = (filePath, json) => writeFileAtomic(filePath, `${json}\n`)

const writeJson = (filePath, value) => writeJsonText(filePath, JSON.stringify(value, null, 2))

const readJson = async (filePath) => {
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf8'))
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'ENOENT') return undefined
    throw error
  }
}

const readJsonOrUndefined = (filePath) => readJson(filePath).catch(() => undefined)

/** Suffix of the untouched copy kept of a save written before v5.39.2 (media inline), made before its first rewrite. */
const LEGACY_BACKUP_SUFFIX = '.pre-v5.39.2.bak'

// How an inline media value looks in a JSON file (saves have always been written with two-space indentation).
const INLINE_MEDIA_PATTERNS = ['"url": "data:', '"blobUrl": "data:', '"url":"data:', '"blobUrl":"data:'].map((text) =>
  Buffer.from(text),
)

/** Whether a saved JSON file holds media inline, read in chunks (an older save can be hundreds of MB). */
const fileHasInlineMedia = async (filePath) => {
  const handle = await fs.open(filePath, 'r').catch(() => undefined)
  if (!handle) return false
  try {
    const chunk = Buffer.alloc(4 * 1024 * 1024)
    const overlap = Math.max(...INLINE_MEDIA_PATTERNS.map((pattern) => pattern.length))
    let carry = Buffer.alloc(0)
    let position = 0
    for (;;) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, position)
      if (bytesRead === 0) return false
      const window = Buffer.concat([carry, chunk.subarray(0, bytesRead)])
      if (INLINE_MEDIA_PATTERNS.some((pattern) => window.includes(pattern))) return true
      carry = window.subarray(Math.max(0, window.length - overlap))
      position += bytesRead
    }
  } finally {
    await handle.close()
  }
}

/**
 * Before a save in the older format (media inline) is first rewritten without its media, keeps an untouched copy beside
 * it: `<file>.pre-v5.39.2.bak`. To go back to an older version, rename the copy back. An existing copy is never replaced.
 */
const backUpLegacyFile = async (filePath) => {
  const backupPath = `${filePath}${LEGACY_BACKUP_SUFFIX}`
  if (await fs.stat(backupPath).then(() => true, () => false)) return
  if (!(await fileHasInlineMedia(filePath))) return
  const tempPath = `${backupPath}.tmp`
  await fs.copyFile(filePath, tempPath)
  await fs.rename(tempPath, backupPath)
}

const projectFolderName = (project) => {
  const name = safeSegment(project?.project?.name, 'Project')
  const id = safeSegment(project?.project?.id, 'project')
  return `${name}__${id}`
}

const isDataUrl = (url) => typeof url === 'string' && url.startsWith('data:')

/** The MIME type of a data URL, read from its header only (the payload can be hundreds of MB). */
const dataUrlMimeType = (url) => {
  const header = url.slice(5, Math.max(5, url.indexOf(',')))
  return header.split(';')[0] || 'application/octet-stream'
}

const dataUrlToBuffer = (url) => {
  const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(url)
  if (!match) return undefined
  const body = match[3] ?? ''
  return {
    mimeType: match[1] || 'application/octet-stream',
    buffer: match[2] ? Buffer.from(body, 'base64') : Buffer.from(decodeURIComponent(body)),
  }
}

const bufferToDataUrl = (buffer, mimeType) => `data:${mimeType || 'application/octet-stream'};base64,${buffer.toString('base64')}`

const extensionForMime = (mimeType) => {
  if (mimeType === 'image/jpeg') return '.jpg'
  if (mimeType === 'image/png') return '.png'
  if (mimeType === 'image/webp') return '.webp'
  if (mimeType === 'image/gif') return '.gif'
  if (mimeType === 'video/mp4') return '.mp4'
  if (mimeType === 'audio/mpeg') return '.mp3'
  if (mimeType === 'audio/wav') return '.wav'
  if (mimeType === 'audio/ogg') return '.ogg'
  return ''
}

const fileExtension = (filename, mimeType) => path.extname(filename || '') || extensionForMime(mimeType)

/** A resource's media value (`{assetId, url, ...}`), if it has one. */
const mediaValue = (resource) => {
  const value = resource?.value
  return value && typeof value === 'object' && typeof value.assetId === 'string' && typeof value.url === 'string'
    ? value
    : undefined
}

/**
 * Every media value (`{assetId, url, ...}`) anywhere in the project: resources, and the copies runs keep in their task
 * snapshots and result metadata.
 */
const visitMediaValues = (node, visit) => {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) {
    for (const item of node) visitMediaValues(item, visit)
    return
  }
  if (typeof node.assetId === 'string' && typeof node.url === 'string') visit(node)
  for (const value of Object.values(node)) visitMediaValues(value, visit)
}

const endpointHeaders = (endpoint) => ({
  ...Object.fromEntries(
    Object.entries(endpoint?.customHeaders ?? {})
      .map(([key, value]) => [key.trim(), String(value)])
      .filter(([key]) => key),
  ),
  ...(endpoint?.auth?.token ? { Authorization: `Bearer ${endpoint.auth.token}` } : {}),
})

const comfyFileFromResource = (resource) => {
  const media = mediaValue(resource)
  if (!media) return undefined
  if (media.comfy) return media.comfy
  if (!resource?.metadata?.endpointId) return undefined

  try {
    const parsed = new URL(media.url)
    const filename = parsed.searchParams.get('filename')
    if (!filename) return undefined
    return {
      endpointId: resource.metadata.endpointId,
      filename,
      subfolder: parsed.searchParams.get('subfolder') ?? '',
      type: parsed.searchParams.get('type') ?? 'output',
    }
  } catch {
    return undefined
  }
}

const fetchComfyAsset = async (project, resource) => {
  const file = comfyFileFromResource(resource)
  if (!file || typeof fetch !== 'function') return undefined
  const endpoint = project?.comfy?.endpoints?.find((item) => item.id === file.endpointId)
  if (!endpoint) return undefined

  const search = new URLSearchParams({
    filename: file.filename,
    subfolder: file.subfolder ?? '',
    type: file.type ?? 'output',
  })
  const response = await fetch(`${String(endpoint.baseUrl).replace(/\/+$/, '')}/view?${search.toString()}`, {
    headers: endpointHeaders(endpoint),
  })
  if (!response.ok) return undefined
  return Buffer.from(await response.arrayBuffer())
}

/** Asset files in `assets/` by file name without extension (an asset id), whatever extension they were given. */
const assetFileIndex = async (assetsDir) => {
  const entries = await fs.readdir(assetsDir, { withFileTypes: true }).catch(() => [])
  return new Map(
    entries
      .filter((entry) => entry.isFile() && !entry.name.endsWith('.tmp'))
      .map((entry) => [path.parse(entry.name).name, entry.name]),
  )
}

const assetFileStem = (assetId) => safeSegment(assetId, 'asset')

/** The asset's file in `assets/`, if there is one with content (an older save could leave an empty file behind). */
const storedAssetFile = async (assetsDir, index, assetId, manifestFile) => {
  const candidates = [manifestFile && path.parse(path.basename(manifestFile)).name, assetFileStem(assetId)]
  for (const stem of candidates) {
    const fileName = stem ? index.get(stem) : undefined
    if (!fileName) continue
    const size = await fs.stat(path.join(assetsDir, fileName)).then((stat) => stat.size, () => 0)
    if (size > 0) return fileName
    index.delete(stem)
  }
  return undefined
}

/**
 * Every asset the project refers to and where its bytes can come from: the asset record, the resources that show it,
 * and media that only a run snapshot still holds (its resource was deleted since). An empty URL is media already left
 * out of `project.json` because its file is in `assets/`.
 */
const projectAssetSources = (project) => {
  const sources = new Map()
  const sourceFor = (assetId) => {
    let source = sources.get(assetId)
    if (!source) {
      source = { id: assetId }
      sources.set(assetId, source)
    }
    return source
  }

  for (const asset of Object.values(project.assets ?? {})) {
    if (!asset?.id) continue
    const source = sourceFor(asset.id)
    source.hasAssetRecord = true
    source.name = asset.name
    source.mimeType = asset.mimeType
    source.sizeBytes = asset.sizeBytes
    if (isDataUrl(asset.blobUrl)) source.dataUrl = asset.blobUrl
  }

  for (const resource of Object.values(project.resources ?? {})) {
    const media = mediaValue(resource)
    if (!media) continue
    const source = sourceFor(media.assetId)
    source.resourceId ??= resource.id
    source.resource ??= resource
    source.name ??= media.filename ?? resource.name
    source.mimeType ??= media.mimeType
    source.sizeBytes ??= media.sizeBytes
    if (!source.dataUrl && isDataUrl(media.url)) source.dataUrl = media.url
  }

  visitMediaValues(project, (media) => {
    if (media.url !== '' && !isDataUrl(media.url)) return
    const source = sourceFor(media.assetId)
    source.name ??= media.filename
    source.mimeType ??= media.mimeType
    source.sizeBytes ??= media.sizeBytes
    if (!source.dataUrl && isDataUrl(media.url)) source.dataUrl = media.url
  })

  return [...sources.values()]
}

/** Writes one asset's bytes to `assets/` unless a file for it is already there; returns the file name, if any. */
const writeAssetFile = async (assetsDir, index, asset, buffer) => {
  const existing = await storedAssetFile(assetsDir, index, asset.id)
  if (existing) return existing
  if (!buffer?.length) return undefined
  const fileName = `${assetFileStem(asset.id)}${fileExtension(asset.name, asset.mimeType)}`
  await writeFileAtomic(path.join(assetsDir, fileName), buffer)
  index.set(assetFileStem(asset.id), fileName)
  return fileName
}

/**
 * Writes each asset's bytes to `assets/` once (a file already there is kept) and `config/assets.json` listing them.
 * Returns the manifest: entries with a `file` are on disk and can be left out of `project.json`.
 */
const writeProjectAssets = async (projectDir, project) => {
  const assetsDir = path.join(projectDir, ASSETS_FOLDER)
  await fs.mkdir(assetsDir, { recursive: true })
  const index = await assetFileIndex(assetsDir)
  const manifest = []

  for (const source of projectAssetSources(project)) {
    const mimeType = (source.dataUrl ? dataUrlMimeType(source.dataUrl) : source.mimeType) || 'application/octet-stream'
    const asset = { id: source.id, name: source.name, mimeType }
    let file = await storedAssetFile(assetsDir, index, source.id)
    let kind = file ? (source.dataUrl ? 'data_url' : 'file') : 'external_reference'

    if (!file && source.dataUrl) {
      file = await writeAssetFile(assetsDir, index, asset, dataUrlToBuffer(source.dataUrl)?.buffer)
      if (file) kind = 'data_url'
    } else if (!file && !source.hasAssetRecord && source.resource) {
      file = await writeAssetFile(assetsDir, index, asset, await fetchComfyAsset(project, source.resource).catch(() => undefined))
      if (file) kind = 'comfyui'
    }

    manifest.push({
      id: source.id,
      ...(source.resourceId ? { resourceId: source.resourceId } : {}),
      name: source.name ?? source.id,
      mimeType,
      sizeBytes: source.sizeBytes ?? 0,
      file,
      source: kind,
    })
  }

  await writeJson(path.join(projectDir, CONFIG_FOLDER, 'assets.json'), manifest)
  return manifest
}

/**
 * The project as JSON text for `project.json`: media whose bytes are in `assets/` keep only their asset id, so the
 * JSON stays small however large the media are (inline copies made it exceed the JS string limit). The project object
 * itself is left as it is.
 */
const projectJsonWithoutStoredMedia = (project, manifest) => {
  const stored = new Set(manifest.filter((entry) => entry.file).map((entry) => entry.id))
  return JSON.stringify(
    project,
    function leaveOutStoredMedia(key, value) {
      if (key === 'blobUrl' && isDataUrl(value) && stored.has(this?.id)) return undefined
      if (
        value &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        typeof value.assetId === 'string' &&
        isDataUrl(value.url) &&
        stored.has(value.assetId)
      ) {
        return { ...value, url: '' }
      }
      return value
    },
    2,
  )
}

/** Leaves out of a loaded project, in place, the inline media whose file is in `assets/` (older saves kept both). */
const stripStoredMedia = (project, storedIds) => {
  for (const asset of Object.values(project.assets ?? {})) {
    if (asset && storedIds.has(asset.id) && isDataUrl(asset.blobUrl)) delete asset.blobUrl
  }
  visitMediaValues(project, (media) => {
    if (storedIds.has(media.assetId) && isDataUrl(media.url)) media.url = ''
  })
  return project
}

const readProjectManifest = async (projectDir) => {
  const manifest = await readJsonOrUndefined(path.join(projectDir, CONFIG_FOLDER, 'assets.json'))
  return Array.isArray(manifest) ? manifest.filter((entry) => entry?.id) : []
}

/** The stored file of an asset as a data URL, with the type the manifest recorded for it. */
const readAssetDataUrl = async (projectDir, manifest, assetId, index) => {
  const entry = manifest.find((item) => item.id === assetId)
  const assetsDir = path.join(projectDir, ASSETS_FOLDER)
  const fileName = await storedAssetFile(assetsDir, index ?? (await assetFileIndex(assetsDir)), assetId, entry?.file)
  if (!fileName) return undefined
  const buffer = await fs.readFile(path.join(projectDir, ASSETS_FOLDER, fileName)).catch(() => undefined)
  if (!buffer?.length) return undefined
  const mimeType = entry?.mimeType || 'application/octet-stream'
  return { dataUrl: bufferToDataUrl(buffer, mimeType), mimeType, sizeBytes: buffer.length, name: entry?.name }
}

/**
 * Puts the bytes from `assets/` back into the project, by asset id: asset records, resources (whatever they pointed
 * at) and every run snapshot or result copy left out of `project.json`. Older saves kept media inline; those load as
 * they are. Mutates and returns `project`; every reference to an asset shares one data URL string.
 */
const hydrateProjectAssets = async (projectDir, project) => {
  const manifest = await readProjectManifest(projectDir)
  if (manifest.length === 0) return project

  project.assets = project.assets ?? {}
  project.resources = project.resources ?? {}
  const loaded = new Map()
  const index = await assetFileIndex(path.join(projectDir, ASSETS_FOLDER))

  for (const entry of manifest) {
    if (!entry.file) continue
    const file = await readAssetDataUrl(projectDir, manifest, entry.id, index)
    if (!file) continue
    loaded.set(entry.id, file)
    const existingAsset = project.assets[entry.id]
    project.assets[entry.id] = {
      id: entry.id,
      name: existingAsset?.name ?? entry.name ?? entry.id,
      mimeType: file.mimeType,
      sizeBytes: file.sizeBytes,
      blobUrl: file.dataUrl,
      createdAt: existingAsset?.createdAt ?? project.project?.createdAt ?? new Date().toISOString(),
    }
  }

  for (const resource of Object.values(project.resources)) {
    const media = mediaValue(resource)
    const file = media ? loaded.get(media.assetId) : undefined
    if (!file) continue
    resource.value = { ...media, url: file.dataUrl, mimeType: file.mimeType, sizeBytes: file.sizeBytes }
  }
  visitMediaValues(project, (media) => {
    const file = loaded.get(media.assetId)
    if (file && (media.url === '' || isDataUrl(media.url))) media.url = file.dataUrl
  })

  return project
}

/**
 * The folder of a project: `<name>__<id>`. A folder for the same id under an earlier name (the project was renamed
 * since) is renamed with it, so its asset files stay with the project.
 */
const projectDirectory = async (root, projectRef) => {
  const folderName = projectFolderName({ project: projectRef })
  const projectDir = path.join(root, folderName)
  if (await fs.stat(projectDir).then((stat) => stat.isDirectory(), () => false)) return projectDir

  const idSuffix = `__${safeSegment(projectRef?.id, 'project')}`
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => [])
  const earlier = entries.find((entry) => entry.isDirectory() && entry.name.endsWith(idSuffix))
  if (earlier) await fs.rename(path.join(root, earlier.name), projectDir).catch(() => undefined)
  await fs.mkdir(projectDir, { recursive: true })
  return projectDir
}

/** Which of these assets have no file in the project's `assets/` yet. */
const missingProjectAssets = async (root, projectRef, assetIds) => {
  const projectDir = await projectDirectory(root, projectRef)
  const assetsDir = path.join(projectDir, ASSETS_FOLDER)
  const index = await assetFileIndex(assetsDir)
  const missing = []
  for (const assetId of assetIds ?? []) {
    if (!(await storedAssetFile(assetsDir, index, assetId))) missing.push(assetId)
  }
  return missing
}

/** Stores one asset sent on its own (a data URL), so the library save that follows can leave it out. */
const saveProjectAsset = async (root, projectRef, asset) => {
  const parsed = isDataUrl(asset?.dataUrl) ? dataUrlToBuffer(asset.dataUrl) : undefined
  if (!asset?.assetId || !parsed?.buffer.length) return { ok: false, error: 'Asset has no inline data' }
  const projectDir = await projectDirectory(root, projectRef)
  const assetsDir = path.join(projectDir, ASSETS_FOLDER)
  await fs.mkdir(assetsDir, { recursive: true })
  const file = await writeAssetFile(
    assetsDir,
    await assetFileIndex(assetsDir),
    { id: asset.assetId, name: asset.name, mimeType: parsed.mimeType || asset.mimeType },
    parsed.buffer,
  )
  return { ok: Boolean(file), file }
}

/** One stored asset of a project, as a data URL. */
const loadProjectAsset = async (root, projectRef, assetId) => {
  const projectDir = await projectDirectory(root, projectRef)
  return readAssetDataUrl(projectDir, await readProjectManifest(projectDir), assetId)
}

const saveProjectLibrary = async (root, payload) => {
  const projects = payload?.projects ?? {}
  const projectJson = {}

  for (const [projectId, project] of Object.entries(projects)) {
    const projectDir = await projectDirectory(root, project.project)
    const manifest = await writeProjectAssets(projectDir, project)
    projectJson[projectId] = projectJsonWithoutStoredMedia(project, manifest)
    const projectJsonPath = path.join(projectDir, CONFIG_FOLDER, 'project.json')
    await backUpLegacyFile(projectJsonPath)
    await writeJsonText(projectJsonPath, projectJson[projectId])
  }

  await backUpLegacyFile(path.join(root, 'library.json'))
  await writeJson(path.join(root, 'library.json'), {
    currentProjectId: payload?.currentProjectId,
    projects: Object.fromEntries(Object.entries(projectJson).map(([projectId, json]) => [projectId, JSON.parse(json)])),
  })
  await writeJson(path.join(root, 'current.json'), {
    currentProjectId: payload?.currentProjectId,
    savedAt: new Date().toISOString(),
  })

  return { ok: true, rootPath: root }
}

/**
 * The saved library. With `{ hydrate: false }` stored media stay out (the project keeps their asset ids) and
 * `storedAssets` lists them per project, to fetch one by one with `loadProjectAsset`: one message with every copy of
 * every medium can be too large to pass to the window.
 */
const loadProjectLibrary = async (root, { hydrate = true } = {}) => {
  const current = await readJson(path.join(root, 'current.json'))
  const projects = {}
  const storedAssets = {}

  try {
    const entries = await fs.readdir(root, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const projectDir = path.join(root, entry.name)
      const project = await readJson(path.join(projectDir, CONFIG_FOLDER, 'project.json'))
      if (!project?.project?.id) continue
      if (hydrate) {
        projects[project.project.id] = await hydrateProjectAssets(projectDir, project).catch(() => project)
        continue
      }
      const assetsDir = path.join(projectDir, ASSETS_FOLDER)
      const index = await assetFileIndex(assetsDir)
      const stored = []
      for (const item of await readProjectManifest(projectDir)) {
        if (item.file && (await storedAssetFile(assetsDir, index, item.id, item.file))) stored.push(item.id)
      }
      projects[project.project.id] = stripStoredMedia(project, new Set(stored))
      storedAssets[project.project.id] = stored
    }
  } catch (error) {
    if (!error || typeof error !== 'object' || error.code !== 'ENOENT') throw error
  }

  // library.json is the fallback for a root without project folders; older saves made it as large as all media inline.
  const library = Object.keys(projects).length > 0 ? undefined : await readJson(path.join(root, 'library.json'))
  if (
    library !== undefined &&
    (!library || typeof library !== 'object' || !library.projects || typeof library.projects !== 'object')
  ) {
    throw new Error('Stored Infinity project library is invalid')
  }
  if (current !== undefined && (!current || typeof current !== 'object')) {
    throw new Error('Stored Infinity current-project metadata is invalid')
  }

  const libraryProjects = library?.projects && typeof library.projects === 'object' ? library.projects : {}
  const loadedProjects = Object.keys(projects).length > 0 ? projects : libraryProjects
  const currentProjectId = current?.currentProjectId ?? library?.currentProjectId ?? Object.keys(loadedProjects)[0]

  if (!currentProjectId || Object.keys(loadedProjects).length === 0) return undefined
  return hydrate ? { currentProjectId, projects: loadedProjects } : { currentProjectId, projects: loadedProjects, storedAssets }
}

module.exports = {
  ASSETS_FOLDER,
  CONFIG_FOLDER,
  hydrateProjectAssets,
  loadProjectAsset,
  loadProjectLibrary,
  missingProjectAssets,
  saveProjectAsset,
  saveProjectLibrary,
}
