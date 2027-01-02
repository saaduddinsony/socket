import customContentRaw from './custom-content.json'
import { CustomContentTypes } from './CustomContent.types'

// [Joshen] See if we can de-dupe any of the logic here with enabled-features
// For now just getting something working going first
// Also not sure if CustomContentTypes is the right way to go here with trying to dynamically type

const customContentStaticObj = customContentRaw as Omit<typeof customContentRaw, '$schema'>
type CustomContent = keyof typeof customContentStaticObj

type SnakeToCamelCase<S extends string> = S extends `${infer First}_${infer Rest}`
  ? `${First}${SnakeToCamelCase<Capitalize<Rest>>}`
  : S

type CustomContentToCamelCase<S extends CustomContent> = S extends `${infer P}:${infer R}`
  ? `${SnakeToCamelCase<P>}${Capitalize<SnakeToCamelCase<R>>}`
  : SnakeToCamelCase<S>

function contentToCamelCase(feature: CustomContent) {
  return feature
    .replace(/:/g, '_')
    .split('_')
    .map((word, index) => (index === 0 ? word : word[0].toUpperCase() + word.slice(1)))
    .join('') as CustomContentToCamelCase<typeof feature>
}

/** Set by a script of this server before anything else runs, see lib/api/self-hosted/brand.ts */
type Brand = { name: string | null; link: { name: string; url: string } | null }

export const brandOfServer = (): Brand =>
  (typeof window !== 'undefined' && (window as { __SOCKET_BRAND__?: Brand }).__SOCKET_BRAND__) || {
    name: null,
    link: null,
  }

const contentOf = (content: CustomContent) =>
  (content === 'app:title' && brandOfServer().name) || customContentStaticObj[content]

export const useCustomContent = <T extends CustomContent[]>(
  contents: T
): {
  [key in CustomContentToCamelCase<T[number]>]:
    | CustomContentTypes[CustomContentToCamelCase<T[number]>]
    | null
} => {
  // [Joshen] Running into some TS errors without the `as` here - must be overlooking something super simple
  return Object.fromEntries(
    contents.map((content) => [contentToCamelCase(content), contentOf(content)])
  ) as {
    [key in CustomContentToCamelCase<T[number]>]:
      | CustomContentTypes[CustomContentToCamelCase<T[number]>]
      | null
  }
}
