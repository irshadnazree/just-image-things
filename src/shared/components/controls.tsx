import type { ReactNode } from 'react'

/** A titled group in a settings sidebar. Controls inside come from just-things-ui. */
export function Section({
  title,
  children,
  aside,
  level = 2,
}: {
  title: string
  children: ReactNode
  aside?: ReactNode
  /** Heading level: 3 for a group nested under another heading. */
  level?: 2 | 3
}) {
  const Heading = level === 3 ? 'h3' : 'h2'
  return (
    <section className="section">
      <header className="section-head">
        <Heading className="jt-label">{title}</Heading>
        {aside}
      </header>
      <div className="section-body">{children}</div>
    </section>
  )
}

