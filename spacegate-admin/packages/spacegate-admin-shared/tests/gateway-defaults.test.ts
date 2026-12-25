import { expect, it } from 'vitest'
import { newGateway, newListener } from '../src/lib/spacegate/model.js'

it('preserves gateway defaults without persisting unused per-gateway OTLP settings', () => {
  expect(newGateway('new-gateway')).toEqual({
    name: 'new-gateway',
    parameters: {
      redis_url: null,
      redis_pool_max_size: null,
      redis_pool_wait_timeout_ms: null,
      redis_pool_create_timeout_ms: null,
      redis_pool_recycle_timeout_ms: null,
      log_level: null,
      lang: null,
      ignore_tls_verification: null,
      enable_x_request_id: false,
    },
    listeners: [{ name: 'http', ip: null, port: 9000, protocol: { type: 'http' }, hostname: null }],
    plugins: [],
  })
})

it('matches the legacy added-listener default', () => {
  expect(newListener()).toEqual({ name: 'new listener', ip: null, port: 8080, protocol: { type: 'http' }, hostname: null })
})
