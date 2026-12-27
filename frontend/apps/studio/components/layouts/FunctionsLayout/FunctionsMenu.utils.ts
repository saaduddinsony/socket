import type { ProductMenuGroup } from '@/components/ui/ProductMenu/ProductMenu.types'

export const generateFunctionsMenu = (ref: string = 'default'): ProductMenuGroup[] => [
  {
    title: 'Manage',
    items: [
      { name: 'Functions', key: 'functions', url: `/project/${ref}/functions`, items: [] },
      { name: 'Secrets', key: 'secrets', url: `/project/${ref}/functions/secrets`, items: [] },
    ],
  },
]

/** `/project/[ref]/functions/secrets` is the Secrets entry, every other page the list */
export const functionsMenuPage = (pathname: string) =>
  pathname.split('/')[4] === 'secrets' ? 'secrets' : 'functions'
