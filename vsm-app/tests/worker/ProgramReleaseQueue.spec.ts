/**
 * @jest-environment node
 */

// a module, not a global script, so these names don't clash with the other worker specs
export {}

let capturedProcessor: (job: any, done: jest.Mock) => Promise<any>
jest.mock('bull', () =>
  jest.fn().mockImplementation(() => ({
    process: jest.fn((fn: any) => {
      capturedProcessor = fn
    }),
    add: jest.fn()
  }))
)

const mockRead = jest.fn()
const mockUpdate = jest.fn()
jest.mock('../../backend/clients/FhirCdrClient', () => ({
  __esModule: true,
  default: {
    getInstance: jest.fn(() => ({
      read: mockRead,
      update: mockUpdate,
      baseUrl: 'http://fhir-server',
      customHeaders: {}
    }))
  }
}))

const mockUndiciFetch = jest.fn()
jest.mock('undici', () => ({
  fetch: (...args: any[]) => mockUndiciFetch(...args),
  Agent: jest.fn().mockImplementation(() => ({}))
}))

jest.mock('../../helpers/fhirResourceHelper', () => ({
  addTerminologyEndpointToParameters: jest.fn(async ({ parameters }: any) => parameters)
}))

const mockHset = jest.fn()
jest.mock('../../cache', () => ({
  __esModule: true,
  default: { getInstance: jest.fn().mockResolvedValue({ hset: (...args: any[]) => mockHset(...args) }) }
}))

jest.mock('../../helpers/server/logger', () => ({
  __esModule: true,
  default: { getLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }) }
}))

jest.mock('../../config', () => ({ DEFAULT_JOB_CONFIG: {}, JOB_EXPIRATION: 3600, QUEUE_OPTIONS: {} }))
jest.mock('../../constants', () => ({
  JOB_STATUS: { IN_PROGRESS: 'in_progress', COMPLETED: 'completed', FAILED: 'failed' }
}))

require('../../worker/ProgramReleaseQueue')

const RELEASE_LABEL_URL = 'http://hl7.org/fhir/StructureDefinition/artifact-releaseLabel'
const RELEASE_DESCRIPTION_URL = 'http://hl7.org/fhir/StructureDefinition/artifact-releaseDescription'

// the draft as the release route leaves it: label first, so the index-0 case is covered too
const draftProgram = (): fhir4.Library => ({
  resourceType: 'Library',
  id: '1891',
  version: '1.6.3-draft',
  status: 'draft',
  type: { coding: [{ code: 'asset-collection' }] },
  extension: [
    { url: RELEASE_LABEL_URL, valueString: '1.0.1' },
    { url: RELEASE_DESCRIPTION_URL, valueMarkdown: 'First release' }
  ]
})

const jobFor = (releaseAsVersion: string) => ({
  id: 'job-1',
  data: { releaseAsVersion, programId: '1891', releaseLabel: '1.0.1', latestFromTxServer: true, userId: 'user-1' },
  progress: jest.fn().mockResolvedValue(undefined)
})
const cacheKey = 'user:user-1:job:job-1'

const STATUS_URL = 'http://fhir-server/$release-status?_jobId=abc'

const fakeResponse = (status: number, body: any = {}, headers: Record<string, string> = {}) => ({
  status,
  ok: status >= 200 && status < 300,
  headers: { get: (name: string) => headers[name] ?? null },
  text: async () => JSON.stringify(body)
})

const accepted = () =>
  fakeResponse(
    202,
    { resourceType: 'OperationOutcome', issue: [{ severity: 'information', code: 'informational' }] },
    { 'Content-Location': STATUS_URL }
  )

// Fake timers so the 10 s waits between status polls pass at once
const runWithPolling = async (job: ReturnType<typeof jobFor>, done: jest.Mock) => {
  jest.useFakeTimers()
  try {
    const run = capturedProcessor(job, done)
    await jest.runAllTimersAsync()
    await run
  } finally {
    jest.useRealTimers()
  }
}

const releasedVersion = () => {
  const [url, init] = mockUndiciFetch.mock.calls[0]
  expect(url).toBe('http://fhir-server/Library/1891/$release')
  return JSON.parse(init.body).parameter.find((p: any) => p.name === 'version').valueString
}

const programWrittenBack = (): fhir4.Library => {
  expect(mockUpdate).toHaveBeenCalledTimes(1)
  const [{ resourceType, id, body }] = mockUpdate.mock.calls[0]
  expect({ resourceType, id }).toEqual({ resourceType: 'Library', id: '1891' })
  return body
}

beforeEach(() => {
  mockRead.mockReset().mockResolvedValue(draftProgram())
  mockUpdate.mockReset().mockResolvedValue({})
  mockUndiciFetch.mockReset()
  mockHset.mockReset()
})

describe('ProgramReleaseQueue', () => {
  it('releases as the requested version', async () => {
    mockUndiciFetch.mockResolvedValue({ ok: true, status: 200 })
    const done = jest.fn()

    await capturedProcessor(jobFor('1.7.0'), done)

    expect(releasedVersion()).toBe('1.7.0')
    expect(mockUpdate).not.toHaveBeenCalled()
    expect(mockHset).toHaveBeenCalledWith(cacheKey, 'status', 'completed')
  })

  it("releases as the draft's own version, minus -draft, when no version is requested", async () => {
    mockUndiciFetch.mockResolvedValue({ ok: true, status: 200 })

    await capturedProcessor(jobFor(''), jest.fn())

    expect(releasedVersion()).toBe('1.6.3')
  })

  it('keeps the draft version and removes the release label when $release fails', async () => {
    mockUndiciFetch.mockResolvedValue({
      ok: false,
      status: 500,
      text: async () => 'HAPI-1361: Failed to parse response from server ... Connect timed out'
    })
    const done = jest.fn()

    await capturedProcessor(jobFor('1.7.0'), done)

    expect(releasedVersion()).toBe('1.7.0')
    const written = programWrittenBack()
    expect(written.version).toBe('1.6.3-draft')
    expect(written.extension).toEqual([{ url: RELEASE_DESCRIPTION_URL, valueMarkdown: 'First release' }])
    expect(mockHset).toHaveBeenCalledWith(cacheKey, 'status', 'failed', 'error', expect.stringContaining('Connect timed out'))
  })

  it('keeps the draft version and removes the release label when the request throws', async () => {
    mockUndiciFetch.mockRejectedValue(new Error('fetch failed'))
    const done = jest.fn()

    await capturedProcessor(jobFor('1.7.0'), done)

    const written = programWrittenBack()
    expect(written.version).toBe('1.6.3-draft')
    expect(written.extension?.some((e) => e.url === RELEASE_LABEL_URL)).toBe(false)
    expect(done).toHaveBeenCalledWith(null, { error: 'fetch failed' })
  })

  it('still completes, keeping the release label, when recording progress fails', async () => {
    mockUndiciFetch.mockResolvedValue({ ok: true, status: 200 })
    const job = jobFor('1.7.0')
    // Handled here because the worker deliberately leaves it unhandled (`void`), and Jest fails a test on an unhandled rejection
    job.progress.mockImplementation(() => {
      const failed = Promise.reject(new Error('Missing key for job job-1. updateProgress'))
      failed.catch(() => {})
      return failed
    })
    const done = jest.fn()

    await capturedProcessor(job, done)

    expect(job.progress).toHaveBeenCalledTimes(3)
    expect(mockUpdate).not.toHaveBeenCalled()
    expect(mockHset).toHaveBeenCalledWith(cacheKey, 'status', 'completed')
    expect(done).toHaveBeenCalledWith(null, { response: 'Finished' })
  })

  describe('when the server accepts the release for async processing', () => {
    it('polls the status URL until the release finishes', async () => {
      mockUndiciFetch
        .mockResolvedValueOnce(accepted())
        .mockResolvedValueOnce(fakeResponse(202, {}, { 'Content-Location': STATUS_URL }))
        .mockResolvedValueOnce(fakeResponse(200, { resourceType: 'Bundle', type: 'transaction-response' }))
      const job = jobFor('1.7.0')
      const done = jest.fn()

      await runWithPolling(job, done)

      expect(mockUndiciFetch.mock.calls[0][1].headers).toEqual(expect.objectContaining({ Prefer: 'respond-async' }))
      expect(releasedVersion()).toBe('1.7.0')
      expect(mockUndiciFetch).toHaveBeenCalledTimes(3)
      expect(mockUndiciFetch).toHaveBeenLastCalledWith(`${STATUS_URL}&_format=json`, expect.objectContaining({ method: 'GET' }))
      expect(mockUpdate).not.toHaveBeenCalled()
      expect(mockHset).toHaveBeenCalledWith(cacheKey, 'status', 'completed')
      expect(done).toHaveBeenCalledWith(null, { response: 'Finished' })
      expect(job.progress.mock.calls).toEqual([[1], [90], [100]])
    })

    it('keeps the draft version and removes the release label when the async job fails', async () => {
      mockUndiciFetch.mockResolvedValueOnce(accepted()).mockResolvedValueOnce(
        fakeResponse(400, {
          resourceType: 'OperationOutcome',
          issue: [{ severity: 'error', code: 'exception', diagnostics: "Library/1891 does not have a status of 'draft'" }]
        })
      )
      const job = jobFor('1.7.0')
      const done = jest.fn()

      await runWithPolling(job, done)

      const written = programWrittenBack()
      expect(written.version).toBe('1.6.3-draft')
      expect(written.extension).toEqual([{ url: RELEASE_DESCRIPTION_URL, valueMarkdown: 'First release' }])
      expect(mockHset).toHaveBeenCalledWith(
        cacheKey,
        'status',
        'failed',
        'error',
        expect.stringContaining("does not have a status of 'draft'")
      )
      expect(job.progress.mock.calls).toEqual([[1], [90]])
    })

    it('keeps the draft version and removes the release label when a status poll throws', async () => {
      mockUndiciFetch.mockResolvedValueOnce(accepted()).mockRejectedValueOnce(new Error('fetch failed'))
      const job = jobFor('1.7.0')
      const done = jest.fn()

      await runWithPolling(job, done)

      const written = programWrittenBack()
      expect(written.version).toBe('1.6.3-draft')
      expect(written.extension?.some((e) => e.url === RELEASE_LABEL_URL)).toBe(false)
      expect(mockHset).toHaveBeenCalledWith(cacheKey, 'status', 'failed', 'error', 'fetch failed')
      expect(done).toHaveBeenCalledWith(null, { error: 'fetch failed' })
      expect(job.progress.mock.calls).toEqual([[1]])
    })
  })
})
