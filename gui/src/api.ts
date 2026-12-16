import type {
  CommandManual,
  GateRequest,
  GuiSettings,
  HighlightPalette,
  LineBreakMode,
  RequestsResponse,
  RotationResponse,
  ServerView,
  StateResponse,
  TerminalView,
  TerminalsResponse,
  TestConnectionResponse,
  TunnelInput,
  TunnelView,
  TunnelsResponse,
  WhitelistMode,
  WhitelistResponse,
  WhitelistRule,
  WhitelistRuleInput,
  WhitelistTestResponse,
} from '@shared/model'

export interface ServerFields {
  name: string
  host: string
  port: number
  username: string
}

/** Les routes sont relatives : l'interface est montée derrière un préfixe résolu par la balise <base>. */
async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`api/${path}`, {
    ...init,
    headers: init?.body ? { 'Content-Type': 'application/json' } : undefined,
  })
  if (!response.ok) {
    let message = `HTTP ${response.status}`
    try {
      const body = await response.json()
      if (body?.error) message = body.error
    } catch {
      // Réponse non JSON : le code HTTP reste le seul message disponible.
    }
    throw new Error(message)
  }
  return (await response.json()) as T
}

function send<T>(method: 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown): Promise<T> {
  return request<T>(path, { method, body: JSON.stringify(body ?? {}) })
}

const server = (id: string) => `servers/${encodeURIComponent(id)}`
const req = (id: string) => `requests/${encodeURIComponent(id)}`
const tunnel = (id: string) => `tunnels/${encodeURIComponent(id)}`

export const api = {
  state: () => request<StateResponse>('state'),
  requests: (serverId: string, sessionId: string | null) =>
    request<RequestsResponse>(`${server(serverId)}/requests?limit=60${sessionId ? `&session=${encodeURIComponent(sessionId)}` : ''}`),
  addServer: (fields: ServerFields) => send<ServerView>('POST', 'servers', fields),
  updateServer: (id: string, fields: ServerFields) => send<ServerView>('PUT', server(id), fields),
  deleteServer: (id: string) => send<{ deleted: true }>('DELETE', server(id)),
  testConnection: (id: string) => send<TestConnectionResponse>('POST', `${server(id)}/test`),
  newKey: (id: string) => send<ServerView>('POST', `${server(id)}/key`),
  rotateKey: (id: string) => send<RotationResponse>('POST', `${server(id)}/key/rotate`),
  revokeKey: (id: string) => send<ServerView>('POST', `${server(id)}/key/revoke`),
  forgetKey: (id: string) => send<ServerView>('POST', `${server(id)}/key/forget`),
  updateNotes: (id: string, notes: string, expectedUpdatedAt: string | null) =>
    send<ServerView>('PUT', `${server(id)}/notes`, { notes, expectedUpdatedAt }),
  disconnect: (id: string) => send<ServerView>('POST', `${server(id)}/disconnect`),
  runManual: (id: string, sessionId: string | null, command: string) => send<GateRequest>('POST', `${server(id)}/manual`, { command, session: sessionId }),
  readManual: (id: string, command: string) => send<CommandManual>('POST', `${server(id)}/man`, { command }),
  closeSession: (sessionId: string) => send<{ closed: true }>('POST', `sessions/${encodeURIComponent(sessionId)}/close`),
  editCommand: (id: string, index: number, command: string) => send<GateRequest>('PUT', `${req(id)}/commands/${index}`, { command }),
  removeCommand: (id: string, index: number) => send<GateRequest>('DELETE', `${req(id)}/commands/${index}`),
  approve: (id: string, note: string) => send<GateRequest>('POST', `${req(id)}/approve`, { note }),
  refuse: (id: string, note: string) => send<GateRequest>('POST', `${req(id)}/refuse`, { note }),
  share: (id: string) => send<GateRequest>('POST', `${req(id)}/share`),
  askQuestion: (id: string, commandIndex: number, statement: string) => send<GateRequest>('POST', `${req(id)}/questions`, { commandIndex, statement }),
  cancelQuestion: (id: string, questionId: string) => send<GateRequest>('DELETE', `${req(id)}/questions/${encodeURIComponent(questionId)}`),
  terminals: () => request<TerminalsResponse>('terminals'),
  openTerminal: (serverId: string, cols: number, rows: number) => send<TerminalView>('POST', 'terminals', { serverId, cols, rows }),
  terminalTicket: (id: string) => send<{ ticket: string }>('POST', `terminals/${encodeURIComponent(id)}/ticket`),
  closeTerminal: (id: string) => send<{ closed: true }>('DELETE', `terminals/${encodeURIComponent(id)}`),
  tunnels: () => request<TunnelsResponse>('tunnels'),
  createTunnel: (input: TunnelInput) => send<TunnelView>('POST', 'tunnels', input),
  updateTunnel: (id: string, input: TunnelInput) => send<TunnelView>('PUT', tunnel(id), input),
  deleteTunnel: (id: string) => send<{ deleted: true }>('DELETE', tunnel(id)),
  startTunnel: (id: string) => send<TunnelView>('POST', `${tunnel(id)}/start`),
  stopTunnel: (id: string) => send<TunnelView>('POST', `${tunnel(id)}/stop`),
  interrupt: (id: string) => send<{ interrupted: true }>('POST', `${req(id)}/interrupt`),
  setPalette: (palette: HighlightPalette) => send<GuiSettings>('PUT', 'settings/palette', { palette }),
  setLineBreaks: (lineBreaks: LineBreakMode) => send<GuiSettings>('PUT', 'settings/line-breaks', { lineBreaks }),
  whitelist: () => request<WhitelistResponse>('whitelist'),
  setWhitelistMode: (serverId: string, mode: WhitelistMode) => send<WhitelistResponse>('PUT', `whitelist/servers/${encodeURIComponent(serverId)}/mode`, { mode }),
  addRule: (scope: string | null, rule: WhitelistRuleInput) => send<WhitelistRule>('POST', 'whitelist/rules', { scope, rule }),
  updateRule: (id: string, scope: string | null, rule: WhitelistRuleInput) => send<WhitelistRule>('PUT', `whitelist/rules/${encodeURIComponent(id)}`, { scope, rule }),
  deleteRule: (id: string) => send<{ deleted: true }>('DELETE', `whitelist/rules/${encodeURIComponent(id)}`),
  testWhitelist: (scope: string | null, command: string) => send<WhitelistTestResponse>('POST', 'whitelist/test', { scope, command }),
}

/**
 * Adresse de la WebSocket d'un terminal, relative au chemin de la page et non à la
 * balise <base> : derrière le gateway manager, seul le chemin de la page est relayé.
 */
export function terminalStreamUrl(id: string, ticket: string): string {
  const path = window.location.pathname.endsWith('/') ? window.location.pathname : `${window.location.pathname}/`
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${protocol}//${window.location.host}${path}api/terminals/${encodeURIComponent(id)}/stream?ticket=${encodeURIComponent(ticket)}`
}
