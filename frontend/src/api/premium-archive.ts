import { webClient } from './client'

export type ArchiveIndex = 'NIFTY' | 'SENSEX'

export interface ArchiveExpiry {
  expiry: string
  has_data: boolean
}

export interface ArchiveStrikes {
  ce: number[]
  pe: number[]
  both: number[]
  spot: number | null
}

export interface ArchiveBar {
  time: number
  open: number
  high: number
  low: number
  close: number
  volume: number
}

/** The plain-language reason an archive request found nothing, plus the nearest strikes on disk. */
export class ArchiveMissingError extends Error {
  readonly nearest: Record<string, number[]>

  constructor(message: string, nearest: Record<string, number[]>) {
    super(message)
    this.nearest = nearest
  }
}

interface Envelope<T> {
  status: string
  data?: T
  message?: string
  nearest?: Record<string, number[]>
}

async function unwrap<T>(request: Promise<{ data: Envelope<T>; status: number }>): Promise<T> {
  const response = await request
  const body = response.data
  if (body.status !== 'success' || body.data === undefined) {
    if (response.status === 404)
      throw new ArchiveMissingError(body.message ?? 'No archive data found.', body.nearest ?? {})
    throw new Error(body.message ?? 'Unable to read the local options archive.')
  }
  return body.data
}

const ok = { validateStatus: () => true }

export const premiumArchiveApi = {
  expiries: (index: ArchiveIndex, day: string, signal?: AbortSignal) =>
    unwrap<ArchiveExpiry[]>(
      webClient.get('/straddle/api/archive/expiries', { params: { index, day }, signal, ...ok })
    ),
  strikes: (index: ArchiveIndex, expiry: string, day: string, signal?: AbortSignal) =>
    unwrap<ArchiveStrikes>(
      webClient.get('/straddle/api/archive/strikes', {
        params: { index, expiry, day },
        signal,
        ...ok,
      })
    ),
  day: (
    body: {
      index: ArchiveIndex
      day: string
      expiry: string
      ce_strike: number
      pe_strike: number
      interval: string
    },
    signal?: AbortSignal
  ) =>
    unwrap<{ bars: ArchiveBar[] }>(
      webClient.post('/straddle/api/archive/day', body, { signal, ...ok })
    ),
}
