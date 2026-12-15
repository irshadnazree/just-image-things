import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '@irshadnazree/just-things-ui/styles.css'
import './index.css'
import { Router } from './Router.tsx'
import { installAgentApi } from './agent/agent-api'

const root = document.getElementById('root')
if (!root) { throw new Error('Missing #root element') }

installAgentApi()
createRoot(root).render(
  <StrictMode>
    <Router />
  </StrictMode>,
)
