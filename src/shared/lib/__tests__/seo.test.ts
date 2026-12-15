import { describe, expect, it } from 'vitest'
import { isHomePath, isVideoFramesPath } from '../router'
import { HOME_SEO, NOT_FOUND_SEO, VIDEO_FRAMES_SEO, seoForPath } from '../seo'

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

describe('route matching for /video-frames', () => {
  it('matches /video-frames route and SEO metadata', () => {
    expect(isVideoFramesPath('/video-frames')).toBe(true)
    expect(isVideoFramesPath('/video-frames/')).toBe(true)
    expect(isVideoFramesPath('/generate')).toBe(false)
    expect(seoForPath('/video-frames')).toEqual(VIDEO_FRAMES_SEO)
  })
})
