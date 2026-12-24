import { createServer } from 'node:net';

const WRITER_LOCK_PORT = 39373;

/** The OS releases the exclusive bind on exit, including when the controller crashes. */
export async function reserveLocalHotelWriter(): Promise<void> {
  const lock = createServer((socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    lock.once('error', (error: NodeJS.ErrnoException) => {
      reject(error.code === 'EADDRINUSE'
        ? new Error('Another local StayPilot process holds the live hotel writer lock.')
        : error);
    });
    lock.listen({ host: '127.0.0.1', port: WRITER_LOCK_PORT, exclusive: true }, resolve);
  });
  lock.unref();
}
