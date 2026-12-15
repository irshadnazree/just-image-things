import { describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS } from '../../../shared/lib/settings'
import type { Settings } from '../../../shared/lib/settings'
import { chooseThreading } from '../batch'

const withFormat = (format: Settings['format']): Settings => ({ ...DEFAULT_SETTINGS, format })

describe('chooseThreading', () => {
  const env = { canMt: true, cores: 16 }

  it('runs at most one full-pool MT AVIF or JPEG XL encoder, else ST lanes', () => {
    for (const format of ['avif', 'jxl'] as const) {
      expect(chooseThreading(withFormat(format), 2, 15, env)).toEqual({ lanes: 1, mtThreads: 16 })
      expect(chooseThreading(withFormat(format), 100, 15, env)).toEqual({ lanes: 17, mtThreads: 1 })
    }
  })

  it('splits cores between MT oxipng lanes and never uses MT without isolation', () => {
    expect(chooseThreading(withFormat('png'), 2, 15, env)).toEqual({ lanes: 2, mtThreads: 8 })
    expect(chooseThreading(withFormat('png'), 3, 15, env)).toEqual({ lanes: 3, mtThreads: 1 })
    expect(chooseThreading(withFormat('avif'), 1, 4, { canMt: false, cores: 16 })).toEqual({ lanes: 1, mtThreads: 1 })
  })
})
