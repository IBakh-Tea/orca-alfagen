import { X509Certificate } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { getCACertificates } from 'node:tls'

// The local install can include a CA bundle. A clean checkout can instead use
// exactly the same corporate root from the OS. Never trust an arbitrary CA
// from a project or add it to Node's global trust store.
const rootPin =
  '42:11:DB:A6:D2:C3:94:59:45:8A:C1:36:71:7E:88:84:28:85:95:CF:8D:E0:D3:53:5D:69:73:61:1C:F7:52:53'
let loaded: string[] | undefined

function local(id: 'root' | 'sub1') {
  try {
    return readFileSync(new URL('../certs/st-ca-' + id + '.pem', import.meta.url), 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return
    throw e
  }
}

function unavailable(): never {
  throw Object.assign(new Error('Corporate certificate missing or invalid'), { code: 'ERR_TLS_CA' })
}
function parse(pem: string) {
  const cert = new X509Certificate(pem)
  if (!cert.ca || cert.toString().trim() !== pem.replace(/\r/g, '').trim()) unavailable()
  return cert
}

export function selectCA(
  root: string | undefined,
  sub: string | undefined,
  system: () => string[]
) {
  try {
    const authority =
      root !== undefined
        ? parse(root)
        : system()
            .map((pem) => {
              try {
                return new X509Certificate(pem)
              } catch {
                return undefined
              }
            })
            .find((c) => c?.fingerprint256 === rootPin)
    if (
      !authority ||
      !authority.ca ||
      authority.fingerprint256 !== rootPin ||
      !authority.verify(authority.publicKey)
    )
      unavailable()
    const result = [authority.toString()]
    if (sub !== undefined) {
      const cert = parse(sub)
      if (!cert.checkIssued(authority) || !cert.verify(authority.publicKey)) unavailable()
      result.push(cert.toString())
    }
    return result
  } catch {
    return unavailable()
  }
}

export function corporateCA() {
  loaded ??= selectCA(local('root'), local('sub1'), () => getCACertificates('system'))
  return loaded
}
