import { describe, it, expect } from 'vitest'
import { isPrivateIp, validatePublicImageUrl } from '../../server/proxy.mjs'

describe('server/proxy.mjs anti-SSRF hardening', () => {
  it('identifica corretamente IPs privados, loopback, link-local e IPv4 mapeado em IPv6', () => {
    expect(isPrivateIp('127.0.0.1')).toBe(true)
    expect(isPrivateIp('10.0.0.1')).toBe(true)
    expect(isPrivateIp('172.16.5.1')).toBe(true)
    expect(isPrivateIp('192.168.1.10')).toBe(true)
    expect(isPrivateIp('169.254.169.254')).toBe(true)
    expect(isPrivateIp('::1')).toBe(true)
    expect(isPrivateIp('::ffff:127.0.0.1')).toBe(true)
    expect(isPrivateIp('::ffff:169.254.169.254')).toBe(true)
    expect(isPrivateIp('fe80::1')).toBe(true)
    expect(isPrivateIp('fc00::1')).toBe(true)

    expect(isPrivateIp('8.8.8.8')).toBe(false)
    expect(isPrivateIp('1.1.1.1')).toBe(false)
    expect(isPrivateIp('2606:4700:4700::1111')).toBe(false)
  })

  it('bloqueia localhost com trailing dot, portas não padrão, esquemas inválidos e IPs privados', async () => {
    await expect(validatePublicImageUrl('http://localhost./img.png')).rejects.toThrow()
    await expect(validatePublicImageUrl('http://localhost:8080/img.png')).rejects.toThrow()
    await expect(validatePublicImageUrl('http://169.254.169.254/latest/meta-data')).rejects.toThrow()
    await expect(validatePublicImageUrl('http://127.0.0.1/img.png')).rejects.toThrow()
    await expect(validatePublicImageUrl('file:///etc/passwd')).rejects.toThrow()
    await expect(validatePublicImageUrl('https://8.8.8.8:8443/img.png')).rejects.toThrow()
    const valid = await validatePublicImageUrl('https://8.8.8.8/img.png')
    expect(valid.href).toBe('https://8.8.8.8/img.png')
  })
})
