import { createRequire } from 'node:module';
import type { SecretVaultPort } from '@main/domain/ports';

const CIPHER_PREFIX = 'dpapi:v1:';

export interface SafeStorageBackend {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export class SecretVaultError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecretVaultError';
  }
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
 * Fails closed if OS credential encryption is unavailable (never stores plaintext fallback).
 */
export class ElectronSecretVault implements SecretVaultPort {
  private backend: SafeStorageBackend | null;

  constructor(backend?: SafeStorageBackend) {
    this.backend = backend ?? null;
  }

  private getBackend(): SafeStorageBackend {
    if (!this.backend) {
      this.backend = resolveElectronSafeStorage();
    }
    return this.backend;
  }

  isEncryptionAvailable(): boolean {
    try {
      return this.getBackend().isEncryptionAvailable();
    } catch {
      return false;
    }
  }

  encrypt(plaintext: string): string {
    if (!plaintext) {
      throw new SecretVaultError('Cannot encrypt an empty secret.');
    }

    const backend = this.getBackend();
    if (!backend.isEncryptionAvailable()) {
      throw new SecretVaultError(
        'OS credential encryption (safeStorage) is unavailable; refusing to persist unencrypted API key.'
      );
    }

    const encryptedBuffer = backend.encryptString(plaintext);
    return `${CIPHER_PREFIX}${encryptedBuffer.toString('base64')}`;
  }

  decrypt(ciphertext: string): string {
    if (!ciphertext.startsWith(CIPHER_PREFIX)) {
      throw new SecretVaultError(
        'Encrypted secret is missing expected dpapi:v1: envelope prefix.'
      );
    }

    const backend = this.getBackend();
    if (!backend.isEncryptionAvailable()) {
      throw new SecretVaultError(
        'OS credential decryption (safeStorage) is unavailable.'
      );
    }

    const base64Payload = ciphertext.slice(CIPHER_PREFIX.length);
    if (!base64Payload) {
      throw new SecretVaultError('Encrypted secret payload is empty.');
    }

    const encryptedBuffer = Buffer.from(base64Payload, 'base64');
    return backend.decryptString(encryptedBuffer);
  }
}
