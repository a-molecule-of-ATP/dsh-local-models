import z from '@deepseek-ai/schemastery'

export const Config = z.object({
  enginePath: z.string().default('').volatile(),
  idleMinutes: z.number().default(10).volatile(),
  autoStartOnRequest: z.boolean().default(true).volatile(),
  prewarmLastModel: z.boolean().default(false).volatile(),
  models: z.array(z.any()).default([]).volatile(),
})

export function resolveConfig(config) {
  return deepResolve(config, 0)
}

const MAX_DEPTH = 6

function deepResolve(value, depth) {
  if (value === null || typeof value !== 'object' || depth >= MAX_DEPTH) return value
  if (typeof value.get === 'function') {
    let inner
    try {
      inner = value.get()
    } catch {
      return undefined
    }
    return deepResolve(inner, depth + 1)
  }
  if (Array.isArray(value)) return value.map((item) => deepResolve(item, depth + 1))
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return value
  const out = {}
  for (const [key, item] of Object.entries(value)) out[key] = deepResolve(item, depth + 1)
  return out
}
