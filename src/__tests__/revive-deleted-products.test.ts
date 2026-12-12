import { describe, it, expect, vi } from 'vitest'
import { reviveDeletedProducts } from '../lib/revive-deleted-products'

describe('reviveDeletedProducts', () => {
  it('ラベルの商品IDをRPCに渡し、空なら呼ばない', async () => {
    const rpc = vi.fn().mockResolvedValue({ error: null })
    await reviveDeletedProducts({ rpc } as never, 'u', [])
    expect(rpc).not.toHaveBeenCalled()
    await reviveDeletedProducts({ rpc } as never, 'u', ['a'])
    expect(rpc).toHaveBeenCalledWith('kakehashi_revive_deleted_products', { p_user: 'u', p_ids: ['a'] })
  })

  it('失敗しても例外を投げない', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const rpc = vi.fn().mockRejectedValue(new Error('x'))
    await expect(reviveDeletedProducts({ rpc } as never, 'u', ['a'])).resolves.toBeUndefined()
  })
})
