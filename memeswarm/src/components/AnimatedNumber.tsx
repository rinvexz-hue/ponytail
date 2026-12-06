import { animate, motion, useMotionValue, useTransform } from 'framer-motion'
import { useEffect, useRef, useState } from 'react'

interface AnimatedNumberProps {
  value: number
  format: (v: number) => string
  className?: string
  duration?: number
  flash?: boolean // briefly tint green/red when the value rises/falls
}

export function AnimatedNumber({ value, format, className, duration = 0.6, flash = false }: AnimatedNumberProps) {
  const motionValue = useMotionValue(value)
  const display = useTransform(motionValue, (latest) => format(latest))
  const prev = useRef(value)
  const [pulse, setPulse] = useState<{ dir: 'up' | 'down'; n: number } | null>(null)

  useEffect(() => {
    const controls = animate(motionValue, value, { duration, ease: [0.22, 1, 0.36, 1] })
    if (flash && value !== prev.current) setPulse((p) => ({ dir: value > prev.current ? 'up' : 'down', n: (p?.n ?? 0) + 1 }))
    prev.current = value
    return controls.stop
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value])

  return (
    <motion.span
      key={pulse?.n ?? 0}
      className={`${className ?? ''} ${pulse ? `flash-${pulse.dir}` : ''}`}
      style={{ fontVariantNumeric: 'tabular-nums', display: 'inline-block' }}
    >
      {display}
    </motion.span>
  )
}
