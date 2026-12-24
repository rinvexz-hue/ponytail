import { create } from 'zustand'
import { swarmEngine } from './simulation'
import { playSoundForEvent } from './sounds'
import type { SimState } from './types'

interface SwarmStore extends SimState {
  selectedAgentId: string | null
  selectAgent: (id: string | null) => void
}

export const useSwarmStore = create<SwarmStore>((set) => ({
  ...swarmEngine.snapshot(),
  selectedAgentId: null,
  selectAgent: (id) => set({ selectedAgentId: id }),
}))

// Singleton: the engine starts once per app lifetime and pushes snapshots
// straight into the store. Sound events are routed separately so playing a
// sound never triggers a React re-render.
swarmEngine.start(
  (snapshot) => useSwarmStore.setState(snapshot),
  (event) => playSoundForEvent(event),
)
