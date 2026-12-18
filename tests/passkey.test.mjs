// The rule for getting off a passkey screen and back to a factor okati can drive.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { looksPasskey } from '../extract.mjs';

test('looksPasskey recognises a WebAuthn prompt, not an ordinary password page', () => {
  assert.equal(looksPasskey('Use your passkey to sign in'), true);
  assert.equal(looksPasskey('Touch ID or enter your security key'), true);
  assert.equal(looksPasskey('Use your phone to sign in'), true);
  assert.equal(looksPasskey('Enter your password'), false);
  assert.equal(looksPasskey('Verification code'), false);
});


