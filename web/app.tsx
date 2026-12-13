import {createRoot} from 'react-dom/client'
import {ensureRequestIds} from './api.ts'
import {Application} from './session.tsx'

ensureRequestIds(crypto)
createRoot(document.getElementById('app')!).render(<Application/>)
