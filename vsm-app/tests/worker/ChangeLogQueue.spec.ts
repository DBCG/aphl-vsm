/**
 * @jest-environment node
 */

let capturedProcessor: (job: any, done: jest.Mock) => Promise<any>
let capturedConcurrency: number | undefined
jest.mock('bull', () =>
  jest.fn().mockImplementation(() => ({
    // Bull accepts process(handler) or process(concurrency, handler); the handler is always last
    process: jest.fn((...args: any[]) => {
      capturedProcessor = args[args.length - 1]
      capturedConcurrency = typeof args[0] === 'number' ? args[0] : undefined
    }),
    add: jest.fn()
  }))
)

const mockChangeLogDiffOperation = jest.fn()
jest.mock('../../helpers/exportExcelHelper', () => ({
  changeLogDiffOperation: (...args: any[]) => mockChangeLogDiffOperation(...args)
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
  JOB_STATUS: { IN_PROGRESS: 'in_progress', COMPLETED: 'completed', FAILED: 'failed' },
  JOB_TYPE: { CHANGE_LOG: 'change_log' }
}))

require('../../worker/ChangeLogQueue')

const job = { id: 'job-1', data: { baseProgramId: 'base', targetProgramId: 'target', userId: 'user-1' }, progress: jest.fn() }
const cacheKey = 'user:user-1:job:job-1'

beforeEach(() => {
  mockChangeLogDiffOperation.mockReset()
  mockHset.mockReset()
  job.progress.mockReset()
})

describe('ChangeLogQueue', () => {
  it('processes up to 3 changelog jobs at once', () => {
    expect(capturedConcurrency).toBe(3)
  })

  it('completes with the decoded Binary payload', async () => {
    mockChangeLogDiffOperation.mockResolvedValue({ resourceType: 'Binary', data: btoa('{"changes":[]}') })
    const done = jest.fn()

    await capturedProcessor(job, done)

    expect(mockHset).toHaveBeenCalledWith(cacheKey, 'status', 'completed')
    expect(done).toHaveBeenCalledWith(null, '{"changes":[]}')
    expect(job.progress.mock.calls).toEqual([[1], [90], [100]])
  })

  it('fails with the OperationOutcome diagnostics of a failed async job', async () => {
    mockChangeLogDiffOperation.mockResolvedValue({
      resourceType: 'OperationOutcome',
      issue: [{ severity: 'error', code: 'exception', diagnostics: 'Library/base not found' }]
    })
    const done = jest.fn()

    await capturedProcessor(job, done)

    expect(mockHset).toHaveBeenCalledWith(cacheKey, 'status', 'failed', 'error', 'Library/base not found')
    expect(done).toHaveBeenCalledWith(null, { error: 'Library/base not found' })
    // Like PackageQueue, a failed job stops at the last checkpoint it reached
    expect(job.progress.mock.calls).toEqual([[1], [90]])
  })

  it('marks the job failed instead of leaving it in progress when the operation throws', async () => {
    mockChangeLogDiffOperation.mockRejectedValue(new Error('Async $create-changelog operation timed out after maximum poll attempts'))
    const done = jest.fn()

    await capturedProcessor(job, done)

    expect(mockHset).toHaveBeenCalledWith(
      cacheKey,
      'status',
      'failed',
      'error',
      'Async $create-changelog operation timed out after maximum poll attempts'
    )
    expect(done).toHaveBeenCalledWith(null, { error: 'Async $create-changelog operation timed out after maximum poll attempts' })
    expect(job.progress.mock.calls).toEqual([[1]])
  })
})
