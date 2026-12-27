// Text that a person is asked to judge, such as a program before it runs, has to look like what
// it is. Some characters have no picture of their own, or make a browser show the ones around
// them in another order. Those are found here, so that they can be shown as their code.

/**
 * Control and format characters (also the ones that change the direction of text), every space
 * but the ordinary one, whatever Unicode says may be left out of sight, and blanks that count as
 * letters or signs. Tab and line feed are what they look like.
 */
const HIDDEN =
  /[\p{Cc}\p{Cf}\p{Zs}\p{Zl}\p{Zp}\p{Co}\p{Cn}\p{Cs}\p{Default_Ignorable_Code_Point}\u2800]/u
const HARMLESS = new Set([' ', '\t', '\n'])

const RIGHT_TO_LEFT =
  /[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\p{Script=Samaritan}\p{Script=Mandaic}\p{Script=Adlam}\p{Script=Hanifi_Rohingya}\p{Script=Mende_Kikakui}]/u

const NAMES: Record<string, string> = {
  '\u0000': 'null',
  '\u0008': 'backspace',
  '\r': 'line end',
  '\u001b': 'escape',
  '\u00a0': 'non-breaking space',
  '\u00ad': 'soft hyphen',
  '\u061c': 'Arabic letter mark',
  '\u200b': 'zero-width space',
  '\u200c': 'zero-width non-joiner',
  '\u200d': 'zero-width joiner',
  '\u200e': 'left-to-right mark',
  '\u200f': 'right-to-left mark',
  '\u2028': 'line separator',
  '\u2029': 'paragraph separator',
  '\u202a': 'left-to-right embedding',
  '\u202b': 'right-to-left embedding',
  '\u202c': 'end of a change of direction',
  '\u202d': 'left-to-right override',
  '\u202e': 'right-to-left override',
  '\u202f': 'narrow non-breaking space',
  '\u2060': 'word joiner',
  '\u2066': 'left-to-right isolate',
  '\u2067': 'right-to-left isolate',
  '\u2068': 'isolate',
  '\u2069': 'end of an isolate',
  '\ufeff': 'byte order mark',
}

export type TextPart = { text: string } | { code: string; name: string; count: number }

const isHidden = (character: string) => HIDDEN.test(character) && !HARMLESS.has(character)

/** The text in the order it has, with every hidden character as its code. Repeats are counted. */
export function visibleParts(text: string): TextPart[] {
  const parts: TextPart[] = []
  let plain = ''
  for (const character of text) {
    if (!isHidden(character)) {
      plain += character
      continue
    }
    if (plain) parts.push({ text: plain })
    plain = ''
    const code = `U+${character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`
    const last = parts.at(-1)
    if (last && 'code' in last && last.code === code) last.count += 1
    else parts.push({ code, name: NAMES[character] ?? 'hidden character', count: 1 })
  }
  if (plain) parts.push({ text: plain })
  return parts
}

/**
 * Lines as Python and JavaScript count them. Both also end a line at a carriage return alone, and
 * JavaScript at two separators of Unicode, where an editor may show no new line. Each line keeps
 * its end, except that `\r\n` becomes `\n`.
 */
export function linesOf(text: string): string[] {
  return (
    text
      .replace(/\r\n/g, '\n')
      .match(/[^\n\r\u2028\u2029]*[\n\r\u2028\u2029]|[^\n\r\u2028\u2029]+$/g) ?? []
  )
}

export function inspect(text: string): { hidden: number; rightToLeft: boolean } {
  let hidden = 0
  for (const character of text.replace(/\r\n/g, '\n')) if (isHidden(character)) hidden += 1
  return { hidden, rightToLeft: RIGHT_TO_LEFT.test(text) }
}
