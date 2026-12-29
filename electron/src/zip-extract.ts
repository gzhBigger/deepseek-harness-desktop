/**
 * Minimal read-only ZIP reader for One Skills packages.
 *
 * Only what a skill package needs: stored/deflated entries, central-directory sizes, and enough
 * validation that an archive cannot write outside the extraction directory or smuggle a symlink.
 * Encryption, ZIP64 and other compression methods are rejected rather than guessed at.
 */

import { inflateRawSync } from 'node:zlib'

export interface ZipEntry {
  readonly path: string
  readonly data: Buffer
}

export interface ZipLimits {
  readonly maxFiles: number
  readonly maxFileBytes: number
  readonly maxTotalBytes: number
}

const EOCD_SIGNATURE = 0x06054b50
const CENTRAL_SIGNATURE = 0x02014b50
const LOCAL_SIGNATURE = 0x04034b50

function invalid(reason: string): never {
  throw new Error(reason)
}

function ensure(bytes: Buffer, offset: number, length: number): void {
  if (offset < 0 || length < 0 || offset + length > bytes.byteLength) invalid('ZIP 文件不完整。')
}

function safeEntryPath(name: string): string {
  if (name === '' || name.includes('\0') || name.includes('\\') || name.includes(':')) {
    invalid('技能包包含非法路径，已拒绝。')
  }
  if (name.startsWith('/')) invalid('技能包包含绝对路径，已拒绝。')
  const directory = name.endsWith('/')
  const trimmed = directory ? name.slice(0, -1) : name
  const parts = trimmed.split('/')
  if (trimmed === '' || parts.some((part) => part === '' || part === '.' || part === '..')) {
    invalid('技能包包含非法路径，已拒绝。')
  }
  return trimmed
}

export function readZipEntries(zip: Buffer, limits: ZipLimits): ZipEntry[] {
  if (zip.byteLength < 22) invalid('不是有效的 ZIP 文件。')
  let eocd = -1
  const lowest = Math.max(0, zip.byteLength - 22 - 0xffff)
  for (let offset = zip.byteLength - 22; offset >= lowest; offset -= 1) {
    if (zip.readUInt32LE(offset) !== EOCD_SIGNATURE) continue
    const commentLength = zip.readUInt16LE(offset + 20)
    if (offset + 22 + commentLength <= zip.byteLength) {
      eocd = offset
      break
    }
  }
  if (eocd < 0) invalid('不是有效的 ZIP 文件。')
  const entryCount = zip.readUInt16LE(eocd + 10)
  const centralSize = zip.readUInt32LE(eocd + 12)
  const centralOffset = zip.readUInt32LE(eocd + 16)
  if (entryCount === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
    invalid('不支持 ZIP64 技能包。')
  }
  ensure(zip, centralOffset, centralSize)

  const entries: ZipEntry[] = []
  let total = 0
  let pointer = centralOffset
  const centralEnd = centralOffset + centralSize
  for (let index = 0; index < entryCount; index += 1) {
    ensure(zip, pointer, 46)
    if (pointer + 46 > centralEnd || zip.readUInt32LE(pointer) !== CENTRAL_SIGNATURE) invalid('ZIP 目录损坏。')
    const flags = zip.readUInt16LE(pointer + 8)
    const method = zip.readUInt16LE(pointer + 10)
    const compressedSize = zip.readUInt32LE(pointer + 20)
    const uncompressedSize = zip.readUInt32LE(pointer + 24)
    const nameLength = zip.readUInt16LE(pointer + 28)
    const extraLength = zip.readUInt16LE(pointer + 30)
    const commentLength = zip.readUInt16LE(pointer + 32)
    const externalAttributes = zip.readUInt32LE(pointer + 38)
    const localOffset = zip.readUInt32LE(pointer + 42)
    ensure(zip, pointer + 46, nameLength)
    const name = zip.subarray(pointer + 46, pointer + 46 + nameLength).toString('utf8')
    pointer += 46 + nameLength + extraLength + commentLength
    if ((flags & 0x1) !== 0) invalid('不支持加密的 ZIP 技能包。')
    if (method !== 0 && method !== 8) invalid('技能包使用了不支持的压缩方式。')
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) {
      invalid('不支持 ZIP64 技能包。')
    }
    const unixMode = (externalAttributes >>> 16) & 0xffff
    if ((unixMode & 0o170000) === 0o120000) invalid('技能包包含符号链接，已拒绝。')
    const directory = name.endsWith('/')
    const relative = safeEntryPath(name)
    if (directory) continue
    if (entries.length >= limits.maxFiles) {
      invalid(`技能文件过多，已拒绝（上限 ${String(limits.maxFiles)}）。`)
    }
    if (uncompressedSize > limits.maxFileBytes) invalid(`技能文件过大：${relative}`)
    if (total + uncompressedSize > limits.maxTotalBytes) invalid('技能包过大，已拒绝。')
    ensure(zip, localOffset, 30)
    if (zip.readUInt32LE(localOffset) !== LOCAL_SIGNATURE) invalid('ZIP 条目损坏。')
    const localNameLength = zip.readUInt16LE(localOffset + 26)
    const localExtraLength = zip.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    ensure(zip, dataStart, compressedSize)
    const compressed = zip.subarray(dataStart, dataStart + compressedSize)
    let data: Buffer
    if (method === 0) {
      if (compressedSize !== uncompressedSize) invalid('ZIP 条目大小不一致。')
      data = Buffer.from(compressed)
    } else {
      try {
        data = inflateRawSync(compressed, { maxOutputLength: limits.maxFileBytes })
      } catch {
        invalid('ZIP 条目解压失败。')
      }
    }
    if (data.byteLength !== uncompressedSize) invalid('ZIP 条目大小不一致。')
    if (data.byteLength > limits.maxFileBytes) invalid(`技能文件过大：${relative}`)
    total += data.byteLength
    if (total > limits.maxTotalBytes) invalid('技能包过大，已拒绝。')
    entries.push({ path: relative, data })
  }
  return entries
}
