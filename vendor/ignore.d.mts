interface Ignore {
  add(patterns: string | string[]): this
  ignores(path: string): boolean
}
export default function ignore(options?: { ignorecase?: boolean }): Ignore
