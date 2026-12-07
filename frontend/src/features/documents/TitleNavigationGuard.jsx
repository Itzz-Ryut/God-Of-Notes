import { useContext, useEffect, useState } from 'react'
import { UNSAFE_DataRouterContext, useBlocker } from 'react-router-dom'
import { LifecycleConfirmation } from './DocumentLifecycleActions.jsx'

export default function TitleNavigationGuard(props) {
  // Static rendering tests use MemoryRouter. Product navigation uses the
  // existing data router; do not install a second router or unload mechanism.
  const router = useContext(UNSAFE_DataRouterContext)
  return router ? <TitleBlocker {...props} /> : null
}

function TitleBlocker({ controller, state }) {
  const blocker = useBlocker(() => controller.getSnapshot().unresolved)
  const [settled, setSettled] = useState(false)
  useEffect(() => {
    if (blocker.state !== 'blocked') { setSettled(false); return }
    let cancelled = false
    controller.flush().then(saved => {
      if (cancelled) return
      if (saved) blocker.proceed()
      else setSettled(true)
    })
    return () => { cancelled = true }
  }, [blocker.state, controller])
  if (blocker.state !== 'blocked') return null
  return <LifecycleConfirmation title={state.draft} pending={!settled || state.busy}
    copy={{ label: 'Leave with retained title', pending: 'Saving title…', description: 'Your title has not been saved. Cancel to resolve it, or leave with a recoverable title draft retained in this tab.' }}
    onCancel={() => blocker.reset()} onConfirm={() => blocker.proceed()} />
}
