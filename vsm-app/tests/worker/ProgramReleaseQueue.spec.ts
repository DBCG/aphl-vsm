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
  data: { releaseAsVersion, programId: '1891', releaseLabel: '1.0.1', latestFromTxServer: true, userId: 'user-1' }
})
const cacheKey = 'user:user-1:job:job-1'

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
})
