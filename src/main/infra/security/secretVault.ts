import { createRequire } from 'node:module';
import type { SecretVaultPort } from '@main/domain/ports';

const CIPHER_PREFIX = 'dpapi:v1:';

export interface SafeStorageAsyncBackend {
  isAsyncEncryptionAvailable(): Promise<boolean>;
  encryptStringAsync(plainText: string): Promise<Buffer>;
  decryptStringAsync(encrypted: Buffer): Promise<{
    shouldReEncrypt: boolean;
    result: string;
  }>;
}

export interface SafeStorageSyncBackend {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export type SafeStorageBackend = SafeStorageAsyncBackend | SafeStorageSyncBackend;

export class SecretVaultError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecretVaultError';
  }
}

function isAsyncBackend(backend: SafeStorageBackend): backend is SafeStorageAsyncBackend {
  return (
    typeof (backend as SafeStorageAsyncBackend).isAsyncEncryptionAvailable === 'function' &&
    typeof (backend as SafeStorageAsyncBackend).encryptStringAsync === 'function' &&
    typeof (backend as SafeStorageAsyncBackend).decryptStringAsync === 'function'
  );
}

function resolveElectronSafeStorage(): SafeStorageBackend {
  try {
    const req = createRequire(import.meta.url);
    const electronModule = req('electron') as {
      safeStorage?: SafeStorageBackend;
    };
    if (!electronModule?.safeStorage) {
      throw new SecretVaultError(
        'Electron safeStorage API is unavailable in this runtime.'
      );
    }
    return electronModule.safeStorage;
  } catch (err) {
    if (err instanceof SecretVaultError) {
      throw err;
    }
    throw new SecretVaultError(
      'Electron safeStorage cannot be loaded outside the Electron main process.'
    );
  }
}

/**
 * Windows DPAPI / OS keychain secret vault backed by Electron safeStorage.
 * Prefers Electron 45+ async safeStorage APIs (zero deprecated sync calls on Electron 45)
 * while remaining compatible with injected sync backends in unit tests.
 * Fails closed if OS credential encryption is unavailable (never stores plaintext fallback).
 */
export class ElectronSecretVault implements SecretVaultPort {
  private backend: SafeStorageBackend | null;
  private asyncAvailability: boolean | null = null;
  private readonly decryptedCache = new Map<string, string>();

  constructor(backend?: SafeStorageBackend) {
    this.backend = backend ?? null;
  }

  private getBackend(): SafeStorageBackend {
    if (!this.backend) {
      this.backend = resolveElectronSafeStorage();
    }
    return this.backend;
  }

  /**
   * Initializes async safeStorage availability on app startup (avoids deprecated sync check).
   */
  async initializeAsync(): Promise<boolean> {
    try {
      const backend = this.getBackend();
      if (isAsyncBackend(backend)) {
        const available = await backend.isAsyncEncryptionAvailable();
        this.asyncAvailability = available;
        return available;
      }
      const available = backend.isEncryptionAvailable();
      this.asyncAvailability = available;
      return available;
    } catch {
      this.asyncAvailability = false;
      return false;
    }
  }

  isEncryptionAvailable(): boolean {
    try {
      const backend = this.getBackend();
      if (isAsyncBackend(backend)) {
        return this.asyncAvailability ?? false;
      }
      return backend.isEncryptionAvailable();
    } catch {
      return false;
    }
  }

  async encryptAsync(plaintext: string): Promise<string> {
    if (!plaintext) {
      throw new SecretVaultError('Cannot encrypt an empty secret.');
    }
    const backend = this.getBackend();
    if (!isAsyncBackend(backend)) {
      return this.encrypt(plaintext);
    }
    const available = await this.ensureAsyncAvailable(backend);
    if (!available) {
      throw new SecretVaultError(
        'OS credential encryption (safeStorage) is unavailable; refusing to persist unencrypted API key.'
      );
    }
    const encryptedBuffer = await backend.encryptStringAsync(plaintext);
    const ciphertext = `${CIPHER_PREFIX}${encryptedBuffer.toString('base64')}`;
    this.decryptedCache.set(ciphertext, plaintext);
    return ciphertext;
  }

  async decryptAsync(
    ciphertext: string
  ): Promise<{ plaintext: string; reEncryptedCiphertext: string | null }> {
    const base64Payload = this.extractPayload(ciphertext);
    const backend = this.getBackend();
    if (!isAsyncBackend(backend)) {
      return { plaintext: this.decrypt(ciphertext), reEncryptedCiphertext: null };
    }
    const available = await this.ensureAsyncAvailable(backend);
    if (!available) {
      throw new SecretVaultError(
        'OS credential decryption (safeStorage) is unavailable.'
      );
    }

    const encryptedBuffer = Buffer.from(base64Payload, 'base64');
    let result = await backend.decryptStringAsync(encryptedBuffer);
    let reEncryptedCiphertext: string | null = null;
    if (result.shouldReEncrypt) {
      const rotatedBuffer = await backend.encryptStringAsync(result.result);
      reEncryptedCiphertext = `${CIPHER_PREFIX}${rotatedBuffer.toString('base64')}`;
      this.decryptedCache.set(reEncryptedCiphertext, result.result);
      if (reEncryptedCiphertext !== ciphertext) {
        this.decryptedCache.delete(ciphertext);
      }
      // Confirm new ciphertext decrypts cleanly when Electron flags rotation.
      const rechecked = await backend.decryptStringAsync(rotatedBuffer);
      result = rechecked;
    } else {
      this.decryptedCache.set(ciphertext, result.result);
    }
    return { plaintext: result.result, reEncryptedCiphertext };
  }

  encrypt(plaintext: string): string {
    if (!plaintext) {
      throw new SecretVaultError('Cannot encrypt an empty secret.');
    }

    const backend = this.getBackend();
    if (isAsyncBackend(backend)) {
      throw new SecretVaultError(
        'Async safeStorage backend requires encryptAsync() instead of deprecated sync encryptString().'
      );
    }
    if (!backend.isEncryptionAvailable()) {
      throw new SecretVaultError(
        'OS credential encryption (safeStorage) is unavailable; refusing to persist unencrypted API key.'
      );
    }

    const encryptedBuffer = backend.encryptString(plaintext);
    return `${CIPHER_PREFIX}${encryptedBuffer.toString('base64')}`;
  }

  decrypt(ciphertext: string): string {
    const cached = this.decryptedCache.get(ciphertext);
    if (cached !== undefined) {
      return cached;
    }
    const base64Payload = this.extractPayload(ciphertext);

    const backend = this.getBackend();
    if (isAsyncBackend(backend)) {
      throw new SecretVaultError(
        'Encrypted secret has not been pre-decrypted via decryptAsync() on the async safeStorage backend.'
      );
    }
    if (!backend.isEncryptionAvailable()) {
      throw new SecretVaultError(
        'OS credential decryption (safeStorage) is unavailable.'
      );
    }

    const encryptedBuffer = Buffer.from(base64Payload, 'base64');
    return backend.decryptString(encryptedBuffer);
  }

  evictCachedCiphertext(ciphertext: string): void {
    this.decryptedCache.delete(ciphertext);
  }

  clearCache(): void {
    this.decryptedCache.clear();
  }

  private async ensureAsyncAvailable(backend: SafeStorageAsyncBackend): Promise<boolean> {
    if (this.asyncAvailability === true) {
      return true;
    }
    const available = await backend.isAsyncEncryptionAvailable();
    this.asyncAvailability = available;
    return available;
  }

  private extractPayload(ciphertext: string): string {
    if (!ciphertext.startsWith(CIPHER_PREFIX)) {
      throw new SecretVaultError(
        'Encrypted secret is missing expected dpapi:v1: envelope prefix.'
      );
    }
    const base64Payload = ciphertext.slice(CIPHER_PREFIX.length);
    if (!base64Payload) {
      throw new SecretVaultError('Encrypted secret payload is empty.');
    }
    return base64Payload;
  }
}
