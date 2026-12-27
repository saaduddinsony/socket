import Link from 'next/link'
import { useRouter } from 'next/router'
import { Button } from 'ui'

/** Stands in for a page that Socket on shared hosting does not have yet. */
export const NotInEdition = () => {
  const { query } = useRouter()
  const home = typeof query.ref === 'string' ? `/project/${query.ref}` : '/'

  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-4 p-6 text-center">
      <h1 className="text-xl text-foreground">
        This page is not in Socket for shared hosting yet
      </h1>
      <p className="max-w-md text-sm text-foreground-light">
        The edition that runs in Docker on a server of your own has it. A
        project can move there with its export, under Settings.
      </p>
      <Button asChild type="default">
        <Link href={home}>Back to the project</Link>
      </Button>
    </main>
  )
}
