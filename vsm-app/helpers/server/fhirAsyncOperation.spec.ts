/**
 * @jest-environment node
 */

const mockFetch = jest.fn()
jest.mock('undici', () => ({
  fetch: (...args: any[]) => mockFetch(...args),
  Agent: jest.fn().mockImplementation(() => ({}))
}))
jest.mock('../../backend/clients/FhirCdrClient', () => ({
  __esModule: true,
  default: { getInstance: () => ({ baseUrl: 'http://fhir', customHeaders: { Authorization: 'Basic abc' } }) }
}))
jest.mock('./logger', () => ({
  __esModule: true,
  default: { getLogger: () => ({ info: jest.fn(), error: jest.fn(), warn: jest.fn() }) }
}))

import { pollAsyncOperation, resolveAsyncResponse } from './fhirAsyncOperation'

const fakeResponse = (status: number, body: any = {}, headers: Record<string, string> = {}) =>
  ({
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (name: string) => headers[name] ?? null },
    json: jest.fn().mockResolvedValue(body),
    text: jest.fn().mockResolvedValue(JSON.stringify(body))
  }) as any

const fast = { intervalMs: 0, maxAttempts: 3 }
const STATUS_URL = 'http://fhir/$create-changelog-status?_jobId=123'

beforeEach(() => mockFetch.mockReset())

describe('resolveAsyncResponse', () => {
  it('returns a synchronous response untouched without polling', async () => {
    const sync = fakeResponse(200, { resourceType: 'Binary' })
    expect(await resolveAsyncResponse(sync, '$create-changelog', fast)).toBe(sync)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('returns a synchronous error response untouched', async () => {
    const sync = fakeResponse(400, { resourceType: 'OperationOutcome' })
    expect(await resolveAsyncResponse(sync, '$create-changelog', fast)).toBe(sync)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('throws when a 202 carries no Content-Location', async () => {
    await expect(resolveAsyncResponse(fakeResponse(202), '$create-changelog', fast)).rejects.toThrow(
      'no Content-Location header'
    )
  })

  it('polls the Content-Location of a 202 until the result is ready', async () => {
    const done = fakeResponse(200, { resourceType: 'Binary', data: 'e30=' })
    mockFetch.mockResolvedValueOnce(fakeResponse(202)).mockResolvedValueOnce(done)

    const result = await resolveAsyncResponse(
      fakeResponse(202, {}, { 'Content-Location': STATUS_URL }),
      '$create-changelog',
      fast
    )

    expect(result).toBe(done)
    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(mockFetch).toHaveBeenCalledWith(
      `${STATUS_URL}&_format=json`,
      expect.objectContaining({ method: 'GET', headers: { Authorization: 'Basic abc' } })
    )
  })
})

describe('pollAsyncOperation', () => {
  it('requests the FHIR encoding via _format so a Binary result is not streamed raw', async () => {
    mockFetch.mockResolvedValueOnce(fakeResponse(200))

    await pollAsyncOperation(STATUS_URL, '$package', { ...fast, format: 'xml' })

    expect(mockFetch).toHaveBeenCalledWith(`${STATUS_URL}&_format=xml`, expect.anything())
  })

  it('returns a failed job response so the caller can read its OperationOutcome', async () => {
    const failed = fakeResponse(500, { resourceType: 'OperationOutcome', issue: [{ diagnostics: 'boom' }] })
    mockFetch.mockResolvedValueOnce(failed)

    expect(await pollAsyncOperation(STATUS_URL, '$create-changelog', fast)).toBe(failed)
  })

  it('throws once the job is still running after the maximum attempts', async () => {
    mockFetch.mockImplementation(async () => fakeResponse(202))

    await expect(pollAsyncOperation(STATUS_URL, '$create-changelog', fast)).rejects.toThrow(
      'Async $create-changelog operation timed out'
    )
    expect(mockFetch).toHaveBeenCalledTimes(3)
  })
})
