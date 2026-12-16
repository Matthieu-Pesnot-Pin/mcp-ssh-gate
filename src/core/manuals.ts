import { COMMAND_NAME, type CommandManual } from "../../shared/model.js";
import { GateError } from "./errors.js";
import type { ServerStore } from "./server-store.js";
import { connectSsh, execScript } from "./ssh-session.js";

const MAN_WIDTH = 100;
const READ_TIMEOUT_MS = 20_000;
const EXIT_NO_MAN = 90;
const EXIT_NO_PAGE = 91;

/** Message du `man` de remplacement des images Ubuntu réduites, livrées sans pages de manuel. */
const MINIMIZED_SYSTEM = /system has been minimized/i;

/**
 * Script qui affiche le manuel de `name` : l'aide de bash pour une commande
 * interne sans programme du même nom (`cd`, `export`), la page de man pour les autres.
 */
function manualScript(name: string): string {
  return [
    `export LC_ALL=C.UTF-8 MANPAGER=cat PAGER=cat MANWIDTH=${MAN_WIDTH}`,
    `unset MAN_KEEP_FORMATTING`,
    `if bash -c '[ -z "$(type -P "$1")" ] && case "$(type -t "$1")" in builtin|keyword) ;; *) false ;; esac' _ '${name}' </dev/null; then`,
    `  bash -c 'help -m "$1"' _ '${name}' </dev/null 2>/dev/null || exit ${EXIT_NO_PAGE}`,
    `  exit 0`,
    `fi`,
    `command -v man >/dev/null 2>&1 || exit ${EXIT_NO_MAN}`,
    `man '${name}' </dev/null 2>/dev/null || exit ${EXIT_NO_PAGE}`,
    ``,
  ].join("\n");
}

/** Retire la mise en forme de terminal : séquences de couleur, gras et souligné par surimpression. */
export function plainManual(output: string): string {
  return output
    .replace(/\x1b\[[0-9;]*m/g, "")
    .replace(/[^\n]\x08/g, "")
    .replace(/\r/g, "")
    .trim();
}

/**
 * Lecture des manuels sur les serveurs, à la demande de l'utilisateur. Chaque
 * lecture a sa propre connexion SSH, distincte des shells des sessions.
 */
export class ManualReader {
  constructor(
    private readonly servers: ServerStore,
    private readonly log: (message: string) => void,
    private readonly timeoutMs = READ_TIMEOUT_MS
  ) {}

  async read(serverId: string, command: unknown): Promise<CommandManual> {
    const name = typeof command === "string" ? command : "";
    if (!COMMAND_NAME.test(name)) throw new GateError("Nom de commande invalide.");
    const server = this.servers.get(serverId);
    if (!server.hostKeyFingerprint) throw new GateError("Teste la connexion à ce serveur avant d'y lire un manuel.");

    const { client } = await connectSsh({
      host: server.host,
      port: server.port,
      username: server.username,
      privateKey: this.servers.privateKey(server.id),
      expectedFingerprint: server.hostKeyFingerprint,
    });
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new GateError(`${server.name} n'a pas renvoyé le manuel de ${name} dans les ${this.timeoutMs / 1000} s.`)), this.timeoutMs);
    });
    try {
      const { code, output } = await Promise.race([execScript(client, manualScript(name)), expired]);
      this.log(`Manual of ${name} read on ${server.id} (code ${code})`);
      if (code === EXIT_NO_MAN) throw new GateError(`La commande man n'est pas installée sur ${server.name}.`);
      if (MINIMIZED_SYSTEM.test(output)) throw new GateError(`${server.name} est un système réduit, sans pages de manuel (la commande unminimize les installe).`);
      const text = plainManual(output);
      if (code === EXIT_NO_PAGE || (code === 0 && !text)) throw new GateError(`Aucun manuel pour ${name} sur ${server.name}.`);
      if (code !== 0) throw new GateError(`Lecture du manuel de ${name} impossible : ${text || `code ${code}`}`);
      return { command: name, text };
    } finally {
      clearTimeout(timer);
      client.end();
    }
  }
}
