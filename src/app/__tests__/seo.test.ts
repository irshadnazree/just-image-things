import { describe, expect, it } from 'vitest'
import { isHomePath } from '../router'
import { HOME_SEO, NOT_FOUND_SEO, seoForPath } from '../seo'

describe('route matching for the 404 page', () => {
  it('treats only / and /index.html as home', () => {
    expect(isHomePath('/')).toBe(true)
    expect(isHomePath('/index.html')).toBe(true)
    expect(isHomePath('/nope')).toBe(false)
    expect(isHomePath('/generate/extra')).toBe(false)
  })

  it('gives unknown paths noindex not-found metadata', () => {
    expect(seoForPath('/')).toEqual(HOME_SEO)
    expect(seoForPath('/does-not-exist')).toEqual(NOT_FOUND_SEO)
    expect(NOT_FOUND_SEO.robots).toContain('noindex')
  })
})
