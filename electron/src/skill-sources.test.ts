import assert from 'node:assert/strict'
import { test } from 'node:test'

import { DEFAULT_ONE_SKILLS_URL, normalizeOneSkillsUrl, oneSkillsUrlIsValid } from './skill-sources.ts'

test('One Skills URL keeps its base path and drops trailing slashes', () => {
  assert.equal(normalizeOneSkillsUrl('  http://10.100.5.21:7788/  '), 'http://10.100.5.21:7788')
  assert.equal(normalizeOneSkillsUrl('https://skills.example/sub/'), 'https://skills.example/sub')
  assert.equal(normalizeOneSkillsUrl(''), '')
  assert.equal(normalizeOneSkillsUrl('   '), '')
  assert.equal(DEFAULT_ONE_SKILLS_URL, 'http://10.100.5.21:7788')
})

test('One Skills URL rejects credentials, queries, hashes and non-http schemes', () => {
  for (const value of ['ftp://host', 'file:///etc/passwd', 'http://user:pw@host', 'http://host?x=1', 'http://host#frag', 'not a url']) {
    assert.equal(normalizeOneSkillsUrl(value), '', value)
    assert.equal(oneSkillsUrlIsValid(value), false, value)
  }
})

test('a blank One Skills URL is valid and means disabled', () => {
  assert.equal(oneSkillsUrlIsValid(''), true)
  assert.equal(oneSkillsUrlIsValid('  '), true)
  assert.equal(oneSkillsUrlIsValid('http://10.100.5.21:7788'), true)
  assert.equal(oneSkillsUrlIsValid(undefined), false)
})
