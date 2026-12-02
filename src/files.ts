import { extractText, getDocumentProxy } from 'unpdf'

/**
 * Извлечение текста из присланных файлов.
 *
 * Поддержаны: PDF (текстовый слой), TXT, MD, CSV, JSON, YAML, LOG.
 * DOCX не поддерживается — предупреждаем отдельно и явно.
 */

export type FileKind = 'pdf' | 'text' | 'unsupported'

export interface FileProfile {
  kind: FileKind
  /** Человеческое название формата */
  label: string
  /** Почему не поддержано */
  reason?: string
}

const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|ya?ml|log|ini|conf|xml|html?)$/i
const TEXT_MIME = /^(text\/|application\/(json|xml|x-yaml|yaml))/i

export function classifyFile(fileName: string, mime: string): FileProfile {
  const name = (fileName || '').toLowerCase()
  const type = (mime || '').toLowerCase()

  if (name.endsWith('.pdf') || type === 'application/pdf') {
    return { kind: 'pdf', label: 'PDF' }
  }

  if (/\.docx?$/i.test(name) || /(wordprocessingml|msword)/.test(type)) {
    return {
      kind: 'unsupported',
      label: 'DOC/DOCX',
      reason: 'Word-документы пока не разбираю',
    }
  }

  if (/\.(xlsx?|ods)$/i.test(name) || /spreadsheet/.test(type)) {
    return { kind: 'unsupported', label: 'Excel', reason: 'таблицы Excel пока не разбираю' }
  }

  if (/\.(pptx?|odp)$/i.test(name) || /presentation/.test(type)) {
    return { kind: 'unsupported', label: 'PowerPoint', reason: 'презентации пока не разбираю' }
  }

  if (/\.(zip|rar|7z|gz|tar)$/i.test(name) || /(zip|compressed|archive)/.test(type)) {
    return { kind: 'unsupported', label: 'архив', reason: 'архивы не распаковываю' }
  }

  if (TEXT_EXT.test(name) || TEXT_MIME.test(type)) {
    return { kind: 'text', label: 'текст' }
  }

  return {
    kind: 'unsupported',
    label: name.split('.').pop()?.toUpperCase() || type || 'неизвестный формат',
    reason: 'этот формат не поддерживаю',
  }
}

export const SUPPORTED_LIST = [
  '📄 **PDF** — текстовый слой (сканы без распознавания не подойдут)',
  '📝 **TXT, MD, CSV, JSON, YAML, LOG** — как есть',
  '🖼 **JPEG, PNG, WebP, GIF** — распознавание картинок',
  '🎤 **голосовые** — расшифровка',
].join('\n')

export const UNSUPPORTED_NOTE = [
  'Не поддерживаются:',
  '• **DOC/DOCX** — пришлите PDF или вставьте текст',
  '• **Excel, PowerPoint** — экспортируйте в PDF',
  '• **архивы** — распакуйте и пришлите нужный файл',
].join('\n')

export class FileError extends Error {}

const MAX_TEXT_CHARS = 60_000

export interface ExtractedFile {
  label: string
  text: string
  /** Сколько страниц в PDF */
  pages?: number
  /** Текст обрезан по лимиту */
  truncated: boolean
}

export async function extractFile(
  bytes: Uint8Array,
  profile: FileProfile,
): Promise<ExtractedFile> {
  if (profile.kind === 'pdf') return extractPdf(bytes)
  if (profile.kind === 'text') return extractPlainText(bytes, profile.label)

  throw new FileError(profile.reason ?? 'формат не поддержан')
}

async function extractPdf(bytes: Uint8Array): Promise<ExtractedFile> {
  try {
    const pdf = await getDocumentProxy(bytes)
    const { totalPages, text } = await extractText(pdf, { mergePages: true })
    const merged = (Array.isArray(text) ? text.join('\n\n') : text).trim()

    if (!merged) {
      throw new FileError(
        'в PDF нет текстового слоя — похоже, это скан. Распознавание сканов пока не поддерживается',
      )
    }

    const truncated = merged.length > MAX_TEXT_CHARS
    return {
      label: 'PDF',
      text: truncated ? merged.slice(0, MAX_TEXT_CHARS) : merged,
      pages: totalPages,
      truncated,
    }
  } catch (e) {
    if (e instanceof FileError) throw e
    throw new FileError(`не удалось разобрать PDF: ${(e as Error).message}`)
  }
}

function extractPlainText(bytes: Uint8Array, label: string): ExtractedFile {
  // BOM → UTF-8 без него
  let view = bytes
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) view = bytes.subarray(3)

  const text = new TextDecoder('utf-8').decode(view).trim()
  if (!text) throw new FileError('файл пустой')

  const truncated = text.length > MAX_TEXT_CHARS
  return {
    label,
    text: truncated ? text.slice(0, MAX_TEXT_CHARS) : text,
    truncated,
  }
}
