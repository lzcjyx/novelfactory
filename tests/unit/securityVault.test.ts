import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { AiGatewayError } from '@main/infra/ai/errors';
import {
  maskApiKeyPreview,
  redactErrorInfo,
  redactSecrets
} from '@main/infra/security/logRedactor';
import {
  ElectronSecretVault,
  SecretVaultError,
  type SafeStorageBackend
} from '@main/infra/security/secretVault';

function createFakeSafeStorage(available = true): SafeStorageBackend {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (plainText: string) =>
      Buffer.from(`ENC(${plainText})`, 'utf8'),
    decryptString: (encrypted: Buffer) => {
      const text = encrypted.toString('utf8');
      if (!text.startsWith('ENC(') || !text.endsWith(')')) {
        throw new Error('Corrupt cipher buffer');
      }
      return text.slice(4, -1);
    }
  };
}

describe('logRedactor & ElectronSecretVault', () => {
  it('redacts sk- keys, AIza keys, Bearer tokens, query params, and explicit secrets', () => {
    const fakeDeepSeek = 'sk-deepseek-secret-9876543210';
    const fakeGemini = 'AIzaSyFakeGeminiKey1234567890abcdef';
    const customToken = 'custom-secret-token-xyz';

    const rawLog = [
      `Authorization: Bearer ${fakeDeepSeek}`,
      `url=https://generativelanguage.googleapis.com/v1beta/models?key=${fakeGemini}`,
      `x-goog-api-key: ${fakeGemini}`,
      `custom=${customToken}`,
      `plain=${fakeDeepSeek}`
    ].join(' | ');

    const sanitized = redactSecrets(rawLog, [customToken]);
    expect(sanitized).not.toContain(fakeDeepSeek);
    expect(sanitized).not.toContain(fakeGemini);
    expect(sanitized).not.toContain(customToken);
    expect(sanitized).toContain('Bearer ***REDACTED***');
    expect(sanitized).toContain('?key=***REDACTED***');
  });

  it('masks API key previews safely for short and standard keys', () => {
    expect(maskApiKeyPreview('sk-1234567890abcd')).toBe('sk-***abcd');
    expect(maskApiKeyPreview('pk-1234567890wxyz')).toBe('pk-***wxyz');
    expect(maskApiKeyPreview('AIzaSyTestKey7890')).toBe('AIza***7890');
    expect(maskApiKeyPreview('short')).toBe('****');
    expect(maskApiKeyPreview('   ')).toBe('');
  });

  it('redacts SiliconFlow pk- keys even without extraSecrets', () => {
    const fakeSf = 'pk-siliconflowFakeKey9876543210';
    const clean = redactSecrets(`Embedding error with token ${fakeSf}`);
    expect(clean).not.toContain(fakeSf);
    expect(clean).toContain('pk-***REDACTED***');

    const err = new AiGatewayError(`Bad response for ${fakeSf}`, {
      code: 'INVALID_JSON',
      retryable: false,
      rawPreview: `{"debug":"${fakeSf}"}`
    });
    expect(err.message).not.toContain(fakeSf);
    expect(err.rawPreview).not.toContain(fakeSf);
    expect(err.rawPreview).toContain('pk-***REDACTED***');
  });

  it('sanitizes errors and circular objects without leaking secrets', () => {
    const circular: Record<string, unknown> = {
      authorization: 'Bearer sk-secret-11112222',
      nested: { message: 'Failed with AIzaSyFakeKey123456789012' }
    };
    circular.self = circular;

    const infoFromCircular = redactErrorInfo(circular);
    expect(infoFromCircular.message).not.toContain('sk-secret-11112222');
    expect(infoFromCircular.message).not.toContain('AIzaSyFakeKey123456789012');
    expect(infoFromCircular.message).toContain('[Circular]');

    const err = Object.assign(
      new Error('401 Unauthorized for key sk-abc123456789'),
      { status: 401, code: 'ERR_AUTH' }
    );
    const infoFromError = redactErrorInfo(err);
    expect(infoFromError.status).toBe(401);
    expect(infoFromError.code).toBe('ERR_AUTH');
    expect(infoFromError.message).not.toContain('sk-abc123456789');
  });

  it('encrypts and decrypts secrets with dpapi:v1: envelope via safeStorage backend', () => {
    const vault = new ElectronSecretVault(createFakeSafeStorage(true));
    expect(vault.isEncryptionAvailable()).toBe(true);

    const secret = 'sk-deepseek-real-looking-test-123456';
    const cipher = vault.encrypt(secret);
    expect(cipher.startsWith('dpapi:v1:')).toBe(true);
    expect(cipher).not.toContain(secret);
    expect(vault.decrypt(cipher)).toBe(secret);
  });

  it('fails closed when safeStorage is unavailable or ciphertext is invalid', () => {
    const unavailableVault = new ElectronSecretVault(createFakeSafeStorage(false));
    expect(unavailableVault.isEncryptionAvailable()).toBe(false);
    expect(() => unavailableVault.encrypt('sk-test-12345678')).toThrow(
      SecretVaultError
    );

    const vault = new ElectronSecretVault(createFakeSafeStorage(true));
    expect(() => vault.encrypt('')).toThrow(SecretVaultError);
    expect(() => vault.decrypt('plaintext-key')).toThrow(SecretVaultError);
    expect(() => vault.decrypt('dpapi:v1:')).toThrow(SecretVaultError);
  });

  it('redacts JSON-quoted headers, x-api-key, ?apiKey=, and AiGatewayError cause', () => {
    const jsonError = JSON.stringify({
      'x-goog-api-key': 'custom-google-secret-xyz',
      'x-api-key': 'custom-xapi-secret-abc',
      apiKey: 'camel-secret-123456'
    });
    const url = 'https://example.test/v1/gen?apiKey=my-query-secret-9999&foo=bar';

    const cleanJson = redactSecrets(jsonError);
    expect(cleanJson).not.toContain('custom-google-secret-xyz');
    expect(cleanJson).not.toContain('custom-xapi-secret-abc');
    expect(cleanJson).not.toContain('camel-secret-123456');

    const cleanUrl = redactSecrets(url);
    expect(cleanUrl).not.toContain('my-query-secret-9999');
    expect(cleanUrl).toContain('?apiKey=***REDACTED***');

    const rawCause = new Error('Upstream failed with sk-raw-cause-secret-123456');
    const wrapped = new AiGatewayError('Gateway failure sk-raw-cause-secret-123456', {
      code: 'AUTH_ERROR',
      retryable: false,
      cause: rawCause,
      secretsToRedact: ['sk-raw-cause-secret-123456']
    });
    const inspected = inspect(wrapped, { depth: 5 });
    expect(inspected).not.toContain('sk-raw-cause-secret-123456');
  });
});
