import { randomBytes } from 'node:crypto'
import { lstatSync, realpathSync, unlinkSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { WebSocketServer } from 'ws'
import { platformRelay } from '../../sip-lab/voice/relay.ts'

// The Linux PBX shares only these Unix sockets with the application.
// It has no access to the database, recordings, voices or provider credentials.
export function claimSocket(path: string) {
  const old = lstatSync(path, { throwIfNoEntry: false })
  if (!old) return
  if (!old.isSocket() || old.uid !== process.getuid?.()) throw Error('Недопустимый путь сокета')
  unlinkSync(path)
}

export function privatePbx(directory: string) {
  const info = lstatSync(directory)
  if (!info.isDirectory() || realpathSync(directory) !== directory || info.uid !== process.getuid?.() ||
      (info.mode & 0o077) || !/^\/[a-zA-Z0-9._/-]{1,83}$/.test(directory)) {
    throw Error('Требуется закрытый каталог для сокетов АТС')
  }
  const path = join(directory, 'media.sock')
  const token = randomBytes(32).toString('hex')
  const relay = platformRelay(token)
  const server = createServer((_req, reply) => reply.writeHead(404).end())
  const media = new WebSocketServer({
    server, path: '/media', maxPayload: 65500, perMessageDeflate: false,
    verifyClient: ({ req }: { req: import('node:http').IncomingMessage }) =>
      relay.available(req, media.clients.size === 0)
  })
  media.on('connection', (ws, request) => {
    if (!relay.accept(ws, request)) ws.terminate()
  })
  return {
    ami: join(directory, 'ami.sock'),
    crm: join(directory, 'glas.sock'),
    address: '10.76.43.1',
    mediaUrl: 'ws+unix://' + path + ':/media',
    token,
    health() {
      if (!server.listening) throw Error('voice_offline')
      return { busy: media.clients.size > 0 }
    },
    async start() {
      claimSocket(path)
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(path, () => { server.off('error', reject); resolve() })
      })
    },
    close() {
      for (const ws of media.clients) ws.terminate()
      media.close()
      server.close()
    }
  }
}

const directory = process.env.GLAS_PBX_DIR
if (directory && process.env.GLAS_PRIVATE_SOCKET !== '1') throw Error('private_socket_required')
export const pbx = directory ? privatePbx(directory) : undefined
