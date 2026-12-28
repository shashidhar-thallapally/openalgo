import { useEffect, useInsertionEffect, useRef } from 'react'
import { useSocketContext } from '@/components/socket/SocketProvider'
import { readJsonReply } from '@/lib/jsonReply'

/**
 * Calls `onReady` each time a freshly downloaded symbol list can be used.
 *
 * Logging in to another broker empties the symbol list and downloads that
 * broker's, and until it is in place every contract lookup and price
 * subscription is refused. Nothing sends a refused one again, so a page opened
 * in the meantime has to ask again itself.
 *
 * The server announces the list with `cache_loaded`, sent after the symbols are
 * in memory; `master_contract_download` is sent before that. An announcement
 * made while this browser was disconnected is lost, so each connection also
 * compares the time of the last download with the one seen before it.
 */
export function useSymbolListReady(onReady: () => void): void {
  const { socket } = useSocketContext()
  const onReadyRef = useRef(onReady)
  useInsertionEffect(() => {
    onReadyRef.current = onReady
  })

  // react-doctor-disable-next-line react-doctor/no-fetch-in-effect -- latestRead drops every reply but the newest, and the cleanup advances it so none lands after unmount
  useEffect(() => {
    if (!socket) return
    let latestRead = 0
    // undefined until a download time has been read; null when nothing was ever downloaded.
    let known: string | null | undefined
    const readDownloadTime = async () => {
      const read = ++latestRead
      try {
        const reply = await readJsonReply<{ last_download_time?: string | null }>(
          await fetch('/api/master-contract/status')
        )
        if (read !== latestRead || reply.last_download_time === undefined) return
        const missed = known !== undefined && known !== reply.last_download_time
        known = reply.last_download_time
        if (missed) onReadyRef.current()
      } catch {
        // The time stays as it was, so the next connection compares against it again.
      }
    }
    const onLoaded = (event: { status?: string }) => {
      if (event.status !== 'success') return
      onReadyRef.current()
      // This download is dealt with; the next connection must not report it again.
      known = undefined
      void readDownloadTime()
    }
    const onConnect = () => void readDownloadTime()
    socket.on('cache_loaded', onLoaded)
    socket.on('connect', onConnect)
    void readDownloadTime()
    return () => {
      latestRead += 1
      socket.off('cache_loaded', onLoaded)
      socket.off('connect', onConnect)
    }
  }, [socket])
}
