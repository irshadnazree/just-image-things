import { runAgent } from './runner'

const root = document.getElementById('root')
if (!root) { throw new Error('Missing #root element') }

const agentToken = new URLSearchParams(location.search).get('agent')
if (agentToken) {
  await runAgent(agentToken, root)
} else {
  root.textContent = 'This page is opened by `bun run agent` (the just-image-things headless CLI) and does nothing on its own.'
}
