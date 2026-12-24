import { describe, it, expect } from 'vitest'
import { generateKeyPairSync } from 'node:crypto'
import { signBytes, verifyBytes, publicKeyOf } from '../pipeline/publish/sign.ts'

const freshKey = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  return {
    priv: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
    pub: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
  }
}

describe('catalog signing — ed25519 roundtrip', () => {
  it('signs and verifies the exact bytes', () => {
    const k = freshKey()
    const bytes = Buffer.from('{"version":"1","generatedAt":"2026-01-15"}')
    const sig = signBytes(bytes, k.priv)
    expect(verifyBytes(bytes, sig, k.pub)).toBe(true)
  })

  it('publicKeyOf derives the matching public key', () => {
    const k = freshKey()
    expect(publicKeyOf(k.priv)).toBe(k.pub)
  })

  it('tampered bytes fail verification — even one bit', () => {
    const k = freshKey()
    const bytes = Buffer.from('catalog-bytes')
    const sig = signBytes(bytes, k.priv)
    const tampered = Buffer.from('catalog-byteX')
    expect(verifyBytes(tampered, sig, k.pub)).toBe(false)
  })

  it('wrong key fails verification — a mirror cannot self-sign', () => {
    const k1 = freshKey()
    const k2 = freshKey()
    const bytes = Buffer.from('catalog')
    const sig = signBytes(bytes, k1.priv)
    expect(verifyBytes(bytes, sig, k2.pub)).toBe(false)
  })

  it('garbage signatures verify false, never throw', () => {
    const k = freshKey()
    expect(verifyBytes(Buffer.from('x'), 'not-base64!!!', k.pub)).toBe(false)
    expect(verifyBytes(Buffer.from('x'), '', k.pub)).toBe(false)
  })
})
