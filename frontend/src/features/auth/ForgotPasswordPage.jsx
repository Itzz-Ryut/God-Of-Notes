import { useState } from 'react'
import { Link } from 'react-router-dom'
import { authApi } from './auth.api.js'
import { getAuthErrorMessage, getAuthFieldErrors } from './authErrors.js'
import { useAuth } from './auth.context.jsx'

function ForgotPasswordPage() {
  const { user } = useAuth()
  const [email, setEmail] = useState(null)
  const emailValue = email ?? user?.email ?? ''
  const returnPath = user ? '/documents' : '/login'
  const returnLabel = user ? 'Back to documents' : 'Back to sign in'
  const [fieldErrors, setFieldErrors] = useState({})
  const [formError, setFormError] = useState(null)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [requestedEmail, setRequestedEmail] = useState(null)

  const clearErrors = () => {
    setFormError(null)
    setFieldErrors({})
  }

  const handleSubmit = async (e) => {
    e.preventDefault()
    if (isSubmitting) return
    clearErrors()

    const errors = {}
    const normalizedEmail = emailValue.trim()
    if (!normalizedEmail) errors.email = 'Email is required'
    else if (normalizedEmail.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) errors.email = 'Enter a valid email address'
    setFieldErrors(errors)
    if (Object.keys(errors).length > 0) return

    setIsSubmitting(true)
    try {
      // The backend deliberately returns the same generic message whether or
      // not an account exists for this email (account-enumeration protection).
      await authApi.forgotPassword({ email: normalizedEmail })
      setRequestedEmail(normalizedEmail)
      setFormError(null)
    } catch (err) {
      setFieldErrors(getAuthFieldErrors(err))
      setFormError(
        getAuthErrorMessage(err, {
          fallback: 'Unable to send a password reset link. Please try again.',
        }),
      )
    } finally {
      setIsSubmitting(false)
    }
  }

  if (requestedEmail !== null) {
    return (
      <div className="auth-page">
        <div className="auth-card">
          <h1 className="auth-brand">GoD of NOTES</h1>
          <h2 className="auth-title">Check your email</h2>
          <div className="auth-success">
            <p>
              If <strong>{requestedEmail}</strong> belongs to an eligible account,
              you&apos;ll receive an email link to set or reset your password.
            </p>
            <p>The link expires in 15 minutes. Only the most recently requested link will work.</p>
          </div>
          <div className="auth-links">
            <Link to={returnPath}>{returnLabel}</Link>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="auth-page">
      <div className="auth-card">
        <h1 className="auth-brand">GoD of NOTES</h1>
        <h2 className="auth-title">Set or reset password</h2>

        <p className="auth-success">
          Enter your account email to receive a password link. Verified Google accounts
          can use the same link to set an initial password and keep Google sign-in.
        </p>

        {formError && (
          <p className="form-error" role="alert">
            {formError}
          </p>
        )}

        <form className="auth-form" onSubmit={handleSubmit} noValidate>
          <div className="form-group">
            <label className="form-label" htmlFor="forgot-email">
              Email
            </label>
            <input
              id="forgot-email"
              className="form-input"
              type="email"
              autoComplete="email"
              value={emailValue}
              onChange={(e) => {
                setEmail(e.target.value)
                clearErrors()
              }}
              disabled={isSubmitting}
            />
            {fieldErrors.email && (
              <p className="field-error" role="alert">
                {fieldErrors.email}
              </p>
            )}
          </div>

          <button className="btn btn-primary" type="submit" disabled={isSubmitting}>
            {isSubmitting ? 'Sending link...' : 'Send password link'}
          </button>
        </form>

        <div className="auth-links">
          <Link to={returnPath}>{returnLabel}</Link>
        </div>
      </div>
    </div>
  )
}

export default ForgotPasswordPage
