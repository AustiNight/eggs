/**
 * Root — picks what the page is.
 *
 *   /demo      → the public sample page. Rendered WITHOUT ClerkProvider, so the
 *                page loads no Clerk script and has no session to read.
 *   everything else → the app, inside ClerkProvider, where every route except
 *                sign-in and sign-up requires a signed-in user (see App.tsx).
 *
 * The demo is its own tree, not a route inside App: nothing under /demo can
 * reach a signed-in page without a full page load through ProtectedRoute.
 */
import React from 'react'
import { BrowserRouter } from 'react-router-dom'
import { ClerkProvider } from '@clerk/clerk-react'
import App from './App'
import Demo from './pages/Demo'

/** Exactly /demo (with or without a trailing slash). Nothing else is public. */
export function isDemoPath(pathname: string): boolean {
  return pathname === '/demo' || pathname === '/demo/'
}

interface RootProps {
  pathname?: string
  publishableKey?: string
}

export default function Root({ pathname = window.location.pathname, publishableKey = '' }: RootProps) {
  if (isDemoPath(pathname)) {
    return (
      <BrowserRouter>
        <Demo />
      </BrowserRouter>
    )
  }
  return (
    <ClerkProvider publishableKey={publishableKey} afterSignOutUrl="/sign-in">
      <App />
    </ClerkProvider>
  )
}
