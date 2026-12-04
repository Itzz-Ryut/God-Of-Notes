import { Navigate, useLocation } from 'react-router-dom'
import { getSafeRedirectLocation } from './authRedirect.js'
import { AUTH_STATUS, useAuth } from './auth.context.jsx'

/**
 * Guard for public/guest-only auth pages (login, register).
 *
 * While the session is still `checking` the guest page is rendered as-is; once
 * restoration resolves, an `authenticated` visitor is redirected to the
 * validated protected return destination, or the authenticated app entry.
 * This agrees with LoginPage so its return navigation cannot be overwritten.
 */
export function GuestOnly({ children }) {
  const { status } = useAuth()
  const location = useLocation()

  if (status === AUTH_STATUS.AUTHENTICATED) {
    return <Navigate to={getSafeRedirectLocation(location.state) ?? "/"} replace />
  }

  return children
}