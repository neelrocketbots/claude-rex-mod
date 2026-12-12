import { expect, test } from 'claude-code/testing'

// What the engine beneath the unit receives: the model each spawn arrived with.
const seen = (on: any) => {
  const models: Array<string | undefined> = []
  on('agent.spawn', (_: unknown, e: any) => {
    models.push(e.model)

    return { agentId: 'a1', model: e.model ?? 'parent-model' }
  })

  return models
}
const spawn = ($: any, over: Record<string, unknown> = {}) =>
  $.agent.spawn({ prompt: 'x', description: 'Review totals.js', ...over } as never)

test('a spawn that named no model gets the default', async ($, on) => {
  const models = seen(on)

  await spawn($)

  expect(models).toEqual(['sonnet'])
})

test('a type in byType gets its tier', { options: { byType: '{"Explore":"haiku"}' } }, async ($, on) => {
  const models = seen(on)

  await spawn($, { subagentType: 'Explore' })
  await spawn($, { subagentType: 'general-purpose' })

  expect(models).toEqual(['haiku', 'sonnet'])
})

test('a spawn that named a model is passed on unchanged', async ($, on) => {
  const models = seen(on)

  await spawn($, { model: 'opus' })

  expect(models).toEqual(['opus'])
})

test('a fork is passed on unchanged', async ($, on) => {
  const models = seen(on)

  await spawn($, { subagentType: 'fork', fork: true })

  expect(models).toEqual([undefined])
})

test('inherit changes nothing', { options: { default: 'inherit' } }, async ($, on) => {
  const models = seen(on)

  await spawn($)

  expect(models).toEqual([undefined])
})

test('byType that is not JSON is ignored and the default applies', { options: { byType: '{Explore: haiku', default: 'opus' } }, async ($, on) => {
  const models = seen(on)

  await spawn($, { subagentType: 'Explore' })

  expect(models).toEqual(['opus'])
})

test('a type listed as inherit in byType keeps its own model', { options: { byType: '{"Explore":"inherit"}' } }, async ($, on) => {
  const models = seen(on)

  await spawn($, { subagentType: 'Explore' })
  await spawn($, { subagentType: 'general-purpose' })

  expect(models).toEqual([undefined, 'sonnet'])
})
