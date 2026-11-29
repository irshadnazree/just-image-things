import type { ReactNode } from 'react'

/** A titled group in a settings sidebar. Controls inside come from just-things-ui. */
export function Section({ title, children, aside }: { title: string; children: ReactNode; aside?: ReactNode }) {
  return (
    <section className="section">
      <header className="section-head">
        <h2 className="jt-label">{title}</h2>
        {aside}
      </header>
      <div className="section-body">{children}</div>
    </section>
  )
}

