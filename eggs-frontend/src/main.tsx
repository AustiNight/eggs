import React from 'react'
import ReactDOM from 'react-dom/client'
import Root from './Root'

const PUBLISHABLE_KEY = import.meta.env.VITE_CLERK_PUBLISHABLE_KEY
if (!PUBLISHABLE_KEY) {
  console.error('Missing VITE_CLERK_PUBLISHABLE_KEY — set it in .env.local')
}

const root = document.getElementById('root')!
ReactDOM.createRoot(root).render(
  <React.StrictMode>
    <Root publishableKey={PUBLISHABLE_KEY ?? ''} />
  </React.StrictMode>
)
