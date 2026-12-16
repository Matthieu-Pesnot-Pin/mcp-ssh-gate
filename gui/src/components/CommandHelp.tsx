import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react'
import { createPortal } from 'react-dom'
import { COMMAND_NAME } from '@shared/model'
import { COMMAND_CATALOG } from '../command-catalog'

/** Ouvre le manuel d'une commande ; null là où les commandes ne sont pas interactives. */
export const OpenManualContext = createContext<((command: string) => void) | null>(null)

const HOVER_DELAY_MS = 250
const GAP = 6
const MARGIN = 8

/**
 * Nom sous lequel chercher l'aide d'une commande telle qu'écrite : le chemin des dossiers
 * système est retiré. Null pour un script désigné par son chemin ou un nom calculé.
 */
function helpName(text: string): string | null {
  if (text === '[') return 'test'
  if (text === '.') return 'source'
  const name = text.replace(/^(?:\/usr(?:\/local)?)?\/s?bin\//, '')
  return COMMAND_NAME.test(name) ? name : null
}

/** Bulle d'aide placée sous la commande, ou au-dessus quand la place manque. */
function HelpBubble({ id, name, anchor }: { id: string; name: string; anchor: DOMRect }) {
  const ref = useRef<HTMLDivElement>(null)
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null)
  const help = Object.hasOwn(COMMAND_CATALOG, name) ? COMMAND_CATALOG[name] : undefined

  useLayoutEffect(() => {
    const { width, height } = ref.current!.getBoundingClientRect()
    const below = anchor.bottom + GAP
    const top = below + height + MARGIN <= window.innerHeight ? below : Math.max(MARGIN, anchor.top - GAP - height)
    setPosition({ left: Math.max(MARGIN, Math.min(anchor.left, window.innerWidth - width - MARGIN)), top })
  }, [anchor])

  return createPortal(
    <div ref={ref} id={id} role="tooltip" className="cmd-help" style={position ?? { left: 0, top: 0, visibility: 'hidden' }}>
      <div className="cmd-help-name">{name}</div>
      <div>{help ? help.summary : 'Pas de résumé pour cette commande.'}</div>
      {help?.options && (
        <dl className="cmd-help-options">
          {help.options.map(([option, description]) => (
            <div key={option}>
              <dt>{option}</dt>
              <dd>{description}</dd>
            </div>
          ))}
        </dl>
      )}
      <div className="cmd-help-hint">Clic : manuel complet</div>
    </div>,
    document.body
  )
}

function InteractiveName({ text, name, className, onOpen }: { text: string; name: string; className: string; onOpen: (command: string) => void }) {
  const id = useId()
  const ref = useRef<HTMLSpanElement>(null)
  const timer = useRef<number | undefined>(undefined)
  const [anchor, setAnchor] = useState<DOMRect | null>(null)

  const show = () => setAnchor(ref.current?.getClientRects()[0] ?? null)
  const hide = () => {
    window.clearTimeout(timer.current)
    setAnchor(null)
  }

  useEffect(() => () => window.clearTimeout(timer.current), [])

  useEffect(() => {
    if (!anchor) return
    window.addEventListener('scroll', hide, true)
    window.addEventListener('resize', hide)
    return () => {
      window.removeEventListener('scroll', hide, true)
      window.removeEventListener('resize', hide)
    }
  }, [anchor])

  function open(event: MouseEvent | KeyboardEvent) {
    event.stopPropagation()
    event.preventDefault()
    hide()
    onOpen(name)
  }

  // Le title vide masque l'infobulle native d'un ancêtre, qui recouvrirait la bulle.
  return (
    <span
      ref={ref}
      className={`${className} cmd-name`}
      role="button"
      tabIndex={0}
      title=""
      aria-describedby={anchor ? id : undefined}
      onPointerEnter={(event) => {
        if (event.pointerType === 'mouse') timer.current = window.setTimeout(show, HOVER_DELAY_MS)
      }}
      onPointerLeave={hide}
      onFocus={(event) => event.currentTarget.matches(':focus-visible') && show()}
      onBlur={hide}
      onClick={open}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') open(event)
        else if (event.key === 'Escape') hide()
      }}
    >
      {text}
      {anchor && <HelpBubble id={id} name={name} anchor={anchor} />}
    </span>
  )
}

/** Nom de commande coloré : son résumé au survol, son manuel au clic. */
export function CommandName({ text, className }: { text: string; className: string }) {
  const onOpen = useContext(OpenManualContext)
  const name = helpName(text)
  if (!onOpen || !name) return <span className={className}>{text}</span>
  return <InteractiveName text={text} name={name} className={className} onOpen={onOpen} />
}
