/**
 * Markdown → Telegram HTML.
 *
 * Telegram понимает только узкий HTML: b, i, s, u, code, pre, a, blockquote,
 * tg-spoiler. Поэтому произвольный markdown модели конвертируем сюда, а при
 * отказе Telegram («can't parse entities») отправитель откатывается на
 * простой текст.
 *
 * Таблицы в Telegram не поддерживаются — оборачиваем их в <pre>, чтобы
 * моноширинный шрифт держал выравнивание.
 */

const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;' }

export function escapeHtml(s: string): string {
  return s.replace(/[&<>]/g, (c) => ESC[c]!)
}

/** Инлайн-разметка одной строки (вход уже без блоков кода). */
function inline(text: string): string {
  let s = escapeHtml(text)

  // код в бэктиках — прячем, чтобы внутри не срабатывали * и _
  const codes: string[] = []
  s = s.replace(/`([^`\n]+)`/g, (_m, c: string) => {
    codes.push(c)
    return `\u0000C${codes.length - 1}\u0000`
  })

  // ссылки [текст](url)
  s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, t: string, u: string) => {
    return `<a href="${u.replace(/"/g, '&quot;')}">${t}</a>`
  })

  // жирный
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
  s = s.replace(/__([^_\n]+)__/g, '<b>$1</b>')

  // курсив (звёздочка/подчёркивание не внутри слова)
  s = s.replace(/(?<![\w*])\*(?!\s)([^*\n]+?)(?<!\s)\*(?![\w*])/g, '<i>$1</i>')
  s = s.replace(/(?<![\w_])_(?!\s)([^_\n]+?)(?<!\s)_(?![\w_])/g, '<i>$1</i>')

  // зачёркнутый
  s = s.replace(/~~([^~\n]+)~~/g, '<s>$1</s>')

  // вернуть код
  s = s.replace(/\u0000C(\d+)\u0000/g, (_m, i: string) => `<code>${codes[Number(i)]}</code>`)

  return s
}

/** Строка таблицы: | a | b | → ячейки, разделитель |---|---| пропускаем. */
function isTableSeparator(line: string): boolean {
  return /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line)
}

function renderTable(rows: string[]): string {
  const cells = rows
    .filter((r) => !isTableSeparator(r))
    .map((r) =>
      r
        .trim()
        .replace(/^\|/, '')
        .replace(/\|$/, '')
        .split('|')
        .map((c) => c.trim()),
    )

  const width: number[] = []
  for (const row of cells) {
    row.forEach((c, i) => {
      width[i] = Math.max(width[i] ?? 0, plainLength(c))
    })
  }

  const lines = cells.map((row) =>
    row
      .map((c, i) => pad(c, width[i] ?? 0))
      .join(' │ ')
      .trimEnd(),
  )

  return `<pre>${escapeHtml(lines.join('\n'))}</pre>`
}

/** Длина без учёта markdown-разметки — чтобы таблица выравнивалась. */
function plainLength(s: string): number {
  return s.replace(/[*_`~]/g, '').length
}

function pad(s: string, width: number): string {
  const len = plainLength(s)
  return len >= width ? s : s + ' '.repeat(width - len)
}

export function markdownToHtml(md: string): string {
  const lines = md.replace(/\r\n/g, '\n').split('\n')
  const out: string[] = []
  let fence: string[] | null = null
  let fenceLang = ''

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!

    // блок кода
    const fenceMatch = /^\s*```([\w+-]*)\s*$/.exec(line)
    if (fenceMatch) {
      if (fence === null) {
        fence = []
        fenceLang = fenceMatch[1] ?? ''
      } else {
        out.push(renderCode(fence.join('\n'), fenceLang))
        fence = null
        fenceLang = ''
      }
      continue
    }
    if (fence !== null) {
      fence.push(line)
      continue
    }

    // таблица: строка с | и следующая — разделитель
    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]!)) {
      const rows = [line, lines[++i]!]
      while (i + 1 < lines.length && lines[i + 1]!.includes('|') && lines[i + 1]!.trim() !== '') {
        rows.push(lines[++i]!)
      }
      out.push(renderTable(rows))
      continue
    }

    // заголовок
    const heading = /^\s{0,3}(#{1,6})\s+(.*)$/.exec(line)
    if (heading) {
      out.push(`<b>${inline(heading[2]!.replace(/\s*#+\s*$/, ''))}</b>`)
      continue
    }

    // горизонтальная линия
    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
      out.push('──────────')
      continue
    }

    // цитата
    if (/^\s*>\s?/.test(line)) {
      out.push(`<blockquote>${inline(line.replace(/^\s*>\s?/, ''))}</blockquote>`)
      continue
    }

    // списки
    const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(line)
    if (bullet) {
      const indent = '  '.repeat(Math.min(4, Math.floor(bullet[1]!.length / 2)))
      out.push(`${indent}• ${inline(bullet[2]!)}`)
      continue
    }

    out.push(inline(line))
  }

  if (fence !== null) out.push(renderCode(fence.join('\n'), fenceLang))
  return out.join('\n')
}

function renderCode(code: string, lang: string): string {
  const cls = lang ? ` class="language-${escapeHtml(lang)}"` : ''
  return `<pre><code${cls}>${escapeHtml(code)}</code></pre>`
}

/** Для логов и /context: убрать разметку, оставить текст. */
export function stripMarkdown(md: string): string {
  return md
    .replace(/```[\w+-]*\n?/g, '')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*_~#]/g, '')
}
