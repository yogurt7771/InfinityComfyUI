import { get, set } from 'idb-keyval'
import type { AssetRecord, MediaResourceValue, ProjectState, Resource } from './types'

export type ProjectAssetFileSource = 'embedded' | 'data_url' | 'comfyui' | 'external_reference'

export type ProjectAssetFileManifestEntry = {
  id: string
  resourceId?: string
  name: string
  mimeType: string
  sizeBytes: number
  file?: string
  source: ProjectAssetFileSource
}

export type ProjectAssetFileEntry = {
  assetId: string
  path: string
  blob: Blob
}

export type CollectedProjectAssetFiles = {
  manifest: ProjectAssetFileManifestEntry[]
  files: ProjectAssetFileEntry[]
}

const mediaValue = (resource: Resource): MediaResourceValue | undefined =>
  typeof resource.value === 'object' && resource.value !== null && 'assetId' in resource.value ? resource.value : undefined

const unsafePackageCharacterPattern = new RegExp('[<>:"/\\\\|?*]', 'g')

const replacePackageControlCharacters = (value: string) =>
  Array.from(value, (character) => (character.charCodeAt(0) <= 0x1f ? '_' : character)).join('')

const safePackageSegment = (value: string, fallback: string) => {
  const cleaned = replacePackageControlCharacters(value)
    .replace(unsafePackageCharacterPattern, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '')
    .slice(0, 96)

  return cleaned || fallback
}

const extensionForMime = (mimeType: string) => {
  const normalized = mimeType.split(';')[0]?.trim().toLowerCase()
  if (normalized === 'image/jpeg') return '.jpg'
  if (normalized === 'image/png') return '.png'
  if (normalized === 'image/webp') return '.webp'
  if (normalized === 'image/gif') return '.gif'
  if (normalized === 'video/mp4') return '.mp4'
  if (normalized === 'video/webm') return '.webm'
  if (normalized === 'video/quicktime') return '.mov'
  if (normalized === 'audio/mpeg') return '.mp3'
  if (normalized === 'audio/wav') return '.wav'
  if (normalized === 'audio/ogg') return '.ogg'
  return ''
}

const fileExtension = (filename: string | undefined, mimeType: string) => {
  const extension = filename?.match(/\.[^./\\]+$/)?.[0]
  return extension || extensionForMime(mimeType)
}

const assetPackagePath = (assetId: string, filename: string | undefined, mimeType: string) =>
  `assets/${safePackageSegment(assetId, 'asset')}${fileExtension(filename, mimeType)}`

export const dataUrlToBlob = (url: string) => {
  const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(url)
  if (!match) return undefined

  const mimeType = match[1] || 'application/octet-stream'
  const payload = match[3] ?? ''
  const binary = match[2] ? atob(payload) : decodeURIComponent(payload)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  return new Blob([bytes], { type: mimeType })
}

const bytesToBase64 = (bytes: Uint8Array) => {
  let binary = ''
  const chunkSize = 0x8000
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize))
  }
  return btoa(binary)
}

export const blobToDataUrl = async (blob: Blob, fallbackMimeType = 'application/octet-stream') => {
  const bytes = new Uint8Array(await blob.arrayBuffer())
  return `data:${blob.type || fallbackMimeType};base64,${bytesToBase64(bytes)}`
}

const cachedAssetPrefix = 'infinity-asset:'

export const cacheProjectAssetBlob = async (assetId: string, blob: Blob, fallbackMimeType = 'application/octet-stream') => {
  if (typeof indexedDB === 'undefined') return blobToDataUrl(blob, fallbackMimeType)
  const url = `${cachedAssetPrefix}${encodeURIComponent(assetId)}`
  const storedBlob = blob.type ? blob : blob.slice(0, blob.size, fallbackMimeType)
  await set(url, storedBlob)
  return url
}

export const readCachedProjectAssetBlob = async (url: string) => {
  if (!url.startsWith(cachedAssetPrefix)) return undefined
  const blob = await get<Blob>(url)
  if (!blob) throw new Error('The local project asset is unavailable')
  return blob
}

const loadUrlBlob = async (url: string) => {
  const cachedBlob = await readCachedProjectAssetBlob(url)
  if (cachedBlob) return cachedBlob
  const dataBlob = dataUrlToBlob(url)
  if (dataBlob) return dataBlob
  const response = await fetch(url)
  if (!response.ok) throw new Error(`Asset fetch failed: ${response.status}`)
  return response.blob()
}

const resourcesByAssetId = (project: ProjectState) => {
  const resources = new Map<string, Resource[]>()
  for (const resource of Object.values(project.resources)) {
    const media = mediaValue(resource)
    if (!media) continue
    resources.set(media.assetId, [...(resources.get(media.assetId) ?? []), resource])
  }
  return resources
}

/** Data that only lives in this browser: inline bytes, an object URL or the IndexedDB asset cache. */
const isLocalMediaUrl = (url: string) =>
  url.startsWith('data:') || url.startsWith('blob:') || url.startsWith(cachedAssetPrefix)

/**
 * Every media value (`{assetId, url, ...}`) anywhere in the project: resources, and the copies runs keep in their task
 * snapshots and result metadata.
 */
const visitMediaValues = (node: unknown, visit: (media: MediaResourceValue) => void) => {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) {
    for (const item of node) visitMediaValues(item, visit)
    return
  }
  const record = node as Record<string, unknown>
  if (typeof record.assetId === 'string' && typeof record.url === 'string') visit(record as unknown as MediaResourceValue)
  for (const value of Object.values(record)) visitMediaValues(value, visit)
}

const assetRecordForId = (
  assetId: string,
  asset: AssetRecord | undefined,
  resources: Resource[],
  snapshotMedia?: MediaResourceValue,
): Omit<AssetRecord, 'createdAt'> => {
  const media = resources.map(mediaValue).find(Boolean) ?? snapshotMedia
  return {
    id: assetId,
    name: asset?.name ?? media?.filename ?? resources[0]?.name ?? assetId,
    mimeType: asset?.mimeType ?? media?.mimeType ?? 'application/octet-stream',
    sizeBytes: asset?.sizeBytes ?? media?.sizeBytes ?? 0,
    blobUrl: asset?.blobUrl,
  }
}

export async function collectProjectAssetFiles(
  project: ProjectState,
  loadBlob: (url: string) => Promise<Blob> = loadUrlBlob,
): Promise<CollectedProjectAssetFiles> {
  const resourcesByAsset = resourcesByAssetId(project)
  // Media only a run snapshot still holds (its resource was deleted since) travels as a file too.
  const snapshotMedia = new Map<string, MediaResourceValue>()
  visitMediaValues(project, (media) => {
    if (!project.assets[media.assetId] && !resourcesByAsset.has(media.assetId) && isLocalMediaUrl(media.url)) {
      snapshotMedia.set(media.assetId, media)
    }
  })
  const assetIds = new Set([...Object.keys(project.assets), ...resourcesByAsset.keys(), ...snapshotMedia.keys()])
  const manifest: ProjectAssetFileManifestEntry[] = []
  const files: ProjectAssetFileEntry[] = []

  for (const assetId of assetIds) {
    const resources = resourcesByAsset.get(assetId) ?? []
    const asset = assetRecordForId(assetId, project.assets[assetId], resources, snapshotMedia.get(assetId))
    const media = resources.map(mediaValue).find(Boolean) ?? snapshotMedia.get(assetId)
    const url = asset.blobUrl ?? media?.url
    const baseManifest = {
      id: assetId,
      resourceId: resources[0]?.id,
      name: asset.name,
      mimeType: asset.mimeType,
      sizeBytes: asset.sizeBytes,
    }

    if (!url) {
      manifest.push({ ...baseManifest, source: 'external_reference' })
      continue
    }

    try {
      const blob = await loadBlob(url)
      const mimeType = blob.type || asset.mimeType
      const file = assetPackagePath(assetId, asset.name, mimeType)
      manifest.push({
        ...baseManifest,
        mimeType,
        sizeBytes: blob.size || asset.sizeBytes,
        file,
        source: 'embedded',
      })
      files.push({ assetId, path: file, blob })
    } catch {
      manifest.push({ ...baseManifest, source: 'external_reference' })
    }
  }

  return { manifest, files }
}

/**
 * The project as it goes into `project.json`: media whose bytes travel as package files keep only their asset id, so the
 * JSON stays small however large the media are (inline copies made it exceed the JS string limit).
 */
export function projectWithoutEmbeddedMedia(project: ProjectState, manifest: ProjectAssetFileManifestEntry[]): ProjectState {
  const embedded = new Set(manifest.filter((entry) => entry.file).map((entry) => entry.id))
  const stripped = structuredClone(project) as ProjectState
  for (const assetId of embedded) {
    const asset = stripped.assets[assetId]
    if (asset?.blobUrl && isLocalMediaUrl(asset.blobUrl)) delete asset.blobUrl
  }
  visitMediaValues(stripped, (media) => {
    if (embedded.has(media.assetId) && isLocalMediaUrl(media.url)) media.url = ''
  })
  return stripped
}

export type LoadedProjectAsset = {
  dataUrl: string
  mimeType: string
  sizeBytes: number
  name?: string
}

/**
 * Puts loaded asset bytes back into the project by asset id, in place: asset records, resources (whatever they pointed
 * at) and the run snapshot / result copies stored without their data. Every reference shares the one data URL string.
 */
export function restoreProjectMedia(project: ProjectState, loaded: Map<string, LoadedProjectAsset>): ProjectState {
  for (const [assetId, file] of loaded) {
    const existingAsset = project.assets[assetId]
    project.assets[assetId] = {
      id: assetId,
      name: existingAsset?.name ?? file.name ?? assetId,
      mimeType: file.mimeType,
      sizeBytes: file.sizeBytes,
      blobUrl: file.dataUrl,
      createdAt: existingAsset?.createdAt ?? project.project.createdAt,
    }
  }

  const resourceMedia = new Set<unknown>()
  for (const resource of Object.values(project.resources)) {
    const media = mediaValue(resource)
    const file = media ? loaded.get(media.assetId) : undefined
    if (!media || !file) continue
    resource.value = { ...media, url: file.dataUrl, mimeType: file.mimeType, sizeBytes: file.sizeBytes }
    resourceMedia.add(resource.value)
  }
  visitMediaValues(project, (media) => {
    const file = loaded.get(media.assetId)
    if (file && !resourceMedia.has(media) && (media.url === '' || isLocalMediaUrl(media.url))) media.url = file.dataUrl
  })

  return project
}

export async function hydrateProjectAssetFiles(
  project: ProjectState,
  manifest: ProjectAssetFileManifestEntry[] | undefined,
  loadBlob: (path: string) => Promise<Blob | undefined>,
): Promise<ProjectState> {
  if (!manifest?.length) return project
  const hydrated = structuredClone(project) as ProjectState
  const loaded = new Map<string, LoadedProjectAsset>()

  for (const entry of manifest) {
    if (!entry.file) continue
    const blob = await loadBlob(entry.file).catch(() => undefined)
    if (!blob) continue

    const mimeType = blob.type || entry.mimeType || 'application/octet-stream'
    loaded.set(entry.id, {
      dataUrl: await blobToDataUrl(blob, mimeType),
      mimeType,
      sizeBytes: blob.size || entry.sizeBytes || 0,
      name: entry.name,
    })
  }

  return restoreProjectMedia(hydrated, loaded)
}

export type InlineProjectMedia = {
  dataUrl: string
  name?: string
  mimeType: string
}

const isDataUrl = (url: unknown): url is string => typeof url === 'string' && url.startsWith('data:')

/** One inline (`data:`) copy of each medium the project holds, by asset id: the asset record's, else the first found. */
export function localMediaByAsset(project: ProjectState): Map<string, InlineProjectMedia> {
  const media = new Map<string, InlineProjectMedia>()
  for (const asset of Object.values(project.assets)) {
    if (isDataUrl(asset.blobUrl)) media.set(asset.id, { dataUrl: asset.blobUrl, name: asset.name, mimeType: asset.mimeType })
  }
  visitMediaValues(project, (value) => {
    if (!media.has(value.assetId) && isDataUrl(value.url)) {
      media.set(value.assetId, { dataUrl: value.url, name: value.filename, mimeType: value.mimeType })
    }
  })
  return media
}

const withoutInlineMedia = (node: unknown, assetIds: Set<string>): unknown => {
  if (!node || typeof node !== 'object') return node
  if (Array.isArray(node)) {
    let changed = false
    const items = node.map((item) => {
      const next = withoutInlineMedia(item, assetIds)
      if (next !== item) changed = true
      return next
    })
    return changed ? items : node
  }

  const record = node as Record<string, unknown>
  let copy: Record<string, unknown> | undefined
  for (const [key, value] of Object.entries(record)) {
    const next = withoutInlineMedia(value, assetIds)
    if (next === value) continue
    copy ??= { ...record }
    copy[key] = next
  }
  if (typeof record.assetId === 'string' && isDataUrl(record.url) && assetIds.has(record.assetId)) {
    copy ??= { ...record }
    copy.url = ''
  }
  if (typeof record.id === 'string' && isDataUrl(record.blobUrl) && assetIds.has(record.id)) {
    copy ??= { ...record }
    delete copy.blobUrl
  }
  return copy ?? record
}

/**
 * The project without the inline data of these assets (stored elsewhere and restored by id with `restoreProjectMedia`).
 * Only the objects on the way to a removed data URL are copied; the project itself is left as it is.
 */
export function projectWithoutMedia(project: ProjectState, assetIds: Set<string>): ProjectState {
  return assetIds.size ? (withoutInlineMedia(project, assetIds) as ProjectState) : project
}
