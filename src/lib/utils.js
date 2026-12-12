import { clsx } from 'clsx'
import { extendTailwindMerge } from 'tailwind-merge'

// Tailwind utilities are prefixed `tw:` in this app (see index.css).
const twMerge = extendTailwindMerge({ prefix: 'tw' })

export function cn(...inputs) {
  return twMerge(clsx(inputs))
}
