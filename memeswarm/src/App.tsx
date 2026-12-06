import { MotionConfig, motion } from 'framer-motion'
import './store'
import { TickerBar } from './components/TickerBar'
import { Header } from './components/Header'
import { KpiRow } from './components/KpiRow'
import { SignalBoard } from './components/SignalBoard'
import { PositionsPanel } from './components/PositionsPanel'
import { TradingPanel } from './components/TradingPanel'
import { SwarmCore } from './components/SwarmCore'
import { AlignmentBar } from './components/AlignmentBar'
import { BacktestPanel } from './components/BacktestPanel'

const SECTIONS = [KpiRow, SignalBoard, PositionsPanel, TradingPanel, SwarmCore, AlignmentBar, BacktestPanel]

export default function App() {
  return (
    // reducedMotion="user": framer-motion skips transform/layout animation for
    // people who've asked their OS for reduced motion.
    <MotionConfig reducedMotion="user">
      <div className="relative min-h-screen bg-void">
        <div className="ambient" aria-hidden>
          <div className="ambient-grid" />
        </div>
        <div className="relative z-10">
          <TickerBar />
          <Header />
          <main>
            {SECTIONS.map((Section, i) => (
              <motion.div
                key={i}
                initial={{ opacity: 0, y: 18 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.55, delay: 0.06 * i, ease: [0.22, 1, 0.36, 1] }}
              >
                <Section />
              </motion.div>
            ))}
          </main>
        </div>
      </div>
    </MotionConfig>
  )
}
