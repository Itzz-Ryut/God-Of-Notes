import { useEffect, useRef, useState } from 'react'
import { io } from 'socket.io-client'
import { API_BASE_URL } from '../api/client.js'
import { CollaborationSession } from './session.js'

const EMPTY_STATE = Object.freeze({ phase: 'connecting', ydoc: null, capability: null, participants: Object.freeze([]), recovery: null, pendingCount: 0 })

export function realtimeUrl() {
  return import.meta.env.VITE_REALTIME_URL ?? new URL(API_BASE_URL, globalThis.location?.origin ?? 'http://localhost:5173').origin
}
export function useDocumentCollaboration(documentId, userId) {
  const session = useRef(null)
  const [state, setState] = useState(EMPTY_STATE)
  useEffect(() => {
    if (!documentId || !userId) return undefined
    let storage
    try { storage = globalThis.sessionStorage } catch { /* private mode: in-memory recovery */ }
    const socket = io(realtimeUrl(), { withCredentials: true, autoConnect: false, reconnectionAttempts: 3, timeout: 10000 })
    const current = new CollaborationSession({ socket, documentId, userId, storage, onChange: setState })
    session.current = current
    current.start()
    return () => { current.stop(); if (session.current === current) session.current = null }
  }, [documentId, userId])
  const visible = state.documentId === documentId && state.userId === userId ? state : EMPTY_STATE
  return { ...visible, session }
}
