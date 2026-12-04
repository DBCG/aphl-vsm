import { Agent, fetch as f, Response } from 'undici'
import FhirClient from '@/backend/clients/FhirCdrClient'
import Logger from '@/helpers/server/logger'

export const ASYNC_POLL_INTERVAL_MS = 10000
export const ASYNC_MAX_POLL_ATTEMPTS = 720 // 2 hours at 10s intervals

const longLivedAgent = () =>
  new Agent({
    connectTimeout: 24 * 60 * 60 * 1000,
    headersTimeout: 24 * 60 * 60 * 1000,
    keepAliveTimeout: 24 * 60 * 60 * 1000,
    keepAliveMaxTimeout: 24 * 60 * 60 * 1000
  })

/**
 * Polls the status URL of an operation that accepted a `Prefer: respond-async` request
 * (FHIR Asynchronous Request Pattern) until the job is no longer `202 Accepted`.
 *
 * Resolves with the final poll response: `200` with the operation result on success, or the
 * failure status with an OperationOutcome body. Callers decide how to treat a non-200 response.
 * Rejects only when the job is still running after the maximum number of poll attempts.
 *
 * `format` is sent as `_format` on the status URL. The poll is a GET with no body, so HAPI cannot fall
 * back to the request Content-Type, and it matches Accept case-sensitively. Without `_format` a `Binary`
 * result is streamed as its raw content and anything else comes back in the server's default encoding.
 */
export const pollAsyncOperation = async (
  statusUrl: string,
  operationName: string,
  {
    intervalMs = ASYNC_POLL_INTERVAL_MS,
    maxAttempts = ASYNC_MAX_POLL_ATTEMPTS,
    format = 'json'
  }: { intervalMs?: number; maxAttempts?: number; format?: 'json' | 'xml' } = {}
): Promise<Response> => {
  const pollUrl = new URL(statusUrl)
  pollUrl.searchParams.set('_format', format)

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, intervalMs))

    const pollResponse = await f(pollUrl.toString(), {
      method: 'GET',
      dispatcher: longLivedAgent(),
      // @ts-ignore
      headers: { ...FhirClient.getInstance().customHeaders }
    })

    if (pollResponse.status !== 202) {
      Logger.getLogger().info(`Async ${operationName} operation finished with status ${pollResponse.status}`)
      return pollResponse
    }
    const progress = pollResponse.headers.get('X-Progress')
    Logger.getLogger().info(`Async ${operationName} still processing${progress ? ': ' + progress : ''}`)
    // Drain the informational OperationOutcome so the connection can be reused
    await pollResponse.text()
  }

  throw new Error(`Async ${operationName} operation timed out after maximum poll attempts`)
}

/**
 * Follows a `202 Accepted` response to its `Content-Location` and polls it to completion.
 * Any other response is returned unchanged, so servers that answer synchronously still work.
 */
export const resolveAsyncResponse = async (
  initialResponse: Response,
  operationName: string,
  pollOptions?: Parameters<typeof pollAsyncOperation>[2]
): Promise<Response> => {
  if (initialResponse.status !== 202) {
    return initialResponse
  }
  const statusUrl = initialResponse.headers.get('Content-Location')
  if (!statusUrl) {
    throw new Error('Server returned 202 but no Content-Location header for async polling')
  }
  await initialResponse.text()
  Logger.getLogger().info(`Async ${operationName} accepted, polling status at: ${statusUrl}`)
  return pollAsyncOperation(statusUrl, operationName, pollOptions)
}
