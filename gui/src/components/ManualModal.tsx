import { useEffect, useRef, useState, type ReactNode } from 'react'
import { LoaderCircle } from 'lucide-react'
import type { ServerView } from '@shared/model'
import { api } from '../api'
import { OpenManualContext } from './CommandHelp'
import { Modal } from './Modals'

/** Manuel d'une commande, lu sur le serveur à l'ouverture. Les titres de section sont en gras. */
function ManualModal({ server, command, onClose }: { server: ServerView; command: string; onClose: () => void }) {
  const [text, setText] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const pageRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    let current = true
    api.readManual(server.id, command).then(
      (manual) => current && setText(manual.text),
      (err: Error) => current && setError(err.message)
    )
    return () => {
      current = false
    }
  }, [server.id, command])

  useEffect(() => pageRef.current?.focus(), [])

  return (
    <Modal
      title={`Manuel de ${command}`}
      wide
      onClose={onClose}
      footer={
        <>
          <span className="modal-foot-note">Lu sur {server.name}.</span>
          <button className="btn btn-secondary" onClick={onClose}>
            Fermer
          </button>
        </>
      }
    >
      <div ref={pageRef} className="man-page" tabIndex={0}>
        {error !== null ? (
          <span className="status-ko">{error}</span>
        ) : text === null ? (
          <span className="man-loading">
            <LoaderCircle size={16} className="spin" />
            Lecture du manuel sur {server.name}…
          </span>
        ) : (
          text.split('\n').map((line, index) => (
            <span key={index} className={/^\S/.test(line) ? 'man-heading' : undefined}>
              {line}
              {'\n'}
            </span>
          ))
        )}
      </div>
    </Modal>
  )
}

/** Rend interactives les commandes affichées dans `children` et ouvre leur manuel, lu sur `server`. */
export function ManualProvider({ server, children }: { server: ServerView; children: ReactNode }) {
  const [command, setCommand] = useState<string | null>(null)
  return (
    <OpenManualContext.Provider value={setCommand}>
      {children}
      {command !== null && <ManualModal server={server} command={command} onClose={() => setCommand(null)} />}
    </OpenManualContext.Provider>
  )
}
